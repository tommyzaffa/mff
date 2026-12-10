// POST /functions/v1/selector-apply
//
// The call for selectors on /selectors/. Validates the application, stores it
// in `selector_applications` (RLS deny-all, service role only) and sends two
// emails: a confirmation to the applicant in their own language, and the whole
// application to the festival office, with Reply-To set to the applicant so the
// office can answer — and send the review film — straight from its inbox.
//
// Nothing is paid and nothing is issued, so there is no token and no state to
// protect beyond the inbox: the rate limit is what keeps someone from using the
// form to mail strangers.

import { db } from "../_shared/db.ts";
import { env } from "../_shared/env.ts";
import { fail, json } from "../_shared/http.ts";
import { esc, layout, sendMail } from "../_shared/mail.ts";
import { secured } from "../_shared/security.ts";

const EDITION = 2027;
const LOCALES = new Set(["it", "en", "fr", "de"]);
const LANGUAGES = new Set(["it", "en", "fr", "de", "es", "pt", "zh"]);
const AVAILABILITY = new Set(["half_day", "one_day", "two_days", "three_plus"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

type Application = {
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  age: number;
  country: string;
  languages: string[];
  languages_other: string | null;
  experience: string;
  availability: string;
  motivation: string;
  notes: string | null;
  locale: string;
};

// Word limits on the three long answers. The form shows a live counter and
// stops at the same numbers; these are the ones that actually hold. Character
// caps sit on top of them for scripts that do not separate words with spaces.
const MAX_WORDS = { experience: 300, motivation: 300, notes: 150 } as const;
const MAX_CHARS = { name: 80, email: 254, other: 200, long: 3000, notes: 2000 } as const;

// Characters nobody types on purpose: C0/C1 controls (newline and tab are
// handled separately), zero-width marks, and the bidirectional overrides that
// can make a name or a line read differently from what it contains.
// deno-lint-ignore no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

// What comes back from the cleaners: the clean text, or why it was refused.
type Clean = { ok: true; value: string } | { ok: false; reason: "missing" | "long" };

// Free text, several lines allowed: Unicode-normalised, invisible characters
// removed, trailing spaces trimmed off each line, at most one blank line in a
// row. Anything that is not a string counts as empty.
function block(v: unknown, maxChars: number, maxWords?: number): Clean {
  if (typeof v !== "string") return { ok: false, reason: "missing" };
  const s = v.normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(INVISIBLE, "")
    .replace(/\t/g, " ")
    .split("\n").map((l) => l.replace(/[ \u00A0]+$/g, "")).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!s) return { ok: false, reason: "missing" };
  if (s.length > maxChars || (maxWords && words(s) > maxWords)) return { ok: false, reason: "long" };
  return { ok: true, value: s };
}

// One line: the same cleaning, then every run of whitespace becomes one space.
function line(v: unknown, maxChars: number): Clean {
  const c = block(v, maxChars * 2);
  if (!c.ok) return c;
  const s = c.value.replace(/\s+/g, " ");
  return s.length > maxChars ? { ok: false, reason: "long" } : { ok: true, value: s };
}

function words(s: string): number {
  const t = s.trim();
  return t ? t.split(/\s+/u).length : 0;
}

// A name is letters, with the odd space, apostrophe, hyphen or dot. No links,
// no markup, no addresses: the usual shape of form spam.
function name(v: unknown): string | null {
  const c = line(v, MAX_CHARS.name);
  if (!c.ok) return null;
  if (!/\p{L}/u.test(c.value)) return null;
  if (/[<>@\/\\{}\[\]|=_*#$%^~`]|https?:|www\./i.test(c.value)) return null;
  return c.value;
}

// The prefix comes from the select, the number from the field. A number that
// already starts with + or 00 is taken as international and the prefix is
// ignored — people paste their number from their phone's contact card.
function phone(cc: unknown, number: unknown): string | null | false {
  if (number == null || (typeof number === "string" && !number.trim())) return null;
  const c = line(number, 40);
  if (!c.ok) return c.reason === "missing" ? null : false;
  const raw = c.value;
  // Digits, spaces and the usual separators only: anything else is not a number.
  if (!/^[+\d][\d\s().\-\/]*$/.test(raw)) return false;
  const intl = /^(\+|00)/.test(raw);
  const digits = raw.replace(/\D/g, "");
  if (intl) {
    const d = raw.startsWith("00") ? digits.slice(2) : digits;
    if (d.length < 6 || d.length > 15) return false;
    return "+" + d;
  }
  const prefix = typeof cc === "string" ? cc.trim() : "";
  if (!/^\+\d{1,4}$/.test(prefix)) return false;
  if (digits.length < 4 || digits.length > 14) return false;
  // Keep the applicant's own grouping, which is how they will read it back.
  const shown = raw.replace(/[^\d ]/g, " ").replace(/\s+/g, " ").trim();
  return `${prefix} ${shown}`;
}

function validate(body: Record<string, unknown>): { app?: Application; bad: string[] } {
  const bad: string[] = [];
  const first = name(body.first_name);
  const last = name(body.last_name);
  const emailC = line(body.email, MAX_CHARS.email);
  const email = emailC.ok ? emailC.value.toLowerCase() : "";
  const ph = phone(body.phone_cc, body.phone);
  const age = typeof body.age === "number" ? body.age : Number(String(body.age ?? "").trim());
  const country = typeof body.country === "string" ? body.country.trim().toUpperCase() : "";
  const langs = Array.isArray(body.languages)
    ? [...new Set(body.languages.filter((l): l is string => typeof l === "string" && LANGUAGES.has(l)))]
    : [];
  const other = line(body.languages_other, MAX_CHARS.other);
  const experience = block(body.experience, MAX_CHARS.long, MAX_WORDS.experience);
  const availability = typeof body.availability === "string" ? body.availability : "";
  const motivation = block(body.motivation, MAX_CHARS.long, MAX_WORDS.motivation);
  const notes = block(body.notes, MAX_CHARS.notes, MAX_WORDS.notes);

  if (!first) bad.push("first_name");
  if (!last) bad.push("last_name");
  if (!EMAIL_RE.test(email) || /[<>()\[\],;:\\"]/.test(email)) bad.push("email");
  if (ph === false) bad.push("phone");
  if (!Number.isInteger(age) || age < 14 || age > 99) bad.push("age");
  if (!/^[A-Z]{2}$/.test(country)) bad.push("country");
  if ((!other.ok && other.reason === "long") || (langs.length === 0 && !other.ok)) bad.push("languages");
  if (!experience.ok) bad.push("experience");
  if (!AVAILABILITY.has(availability)) bad.push("availability");
  if (!motivation.ok) bad.push("motivation");
  if (!notes.ok && notes.reason === "long") bad.push("notes");
  if (body.volunteer !== true || body.privacy !== true) bad.push("consent");

  if (bad.length) return { bad };
  return {
    bad,
    app: {
      first_name: first!,
      last_name: last!,
      email,
      phone: ph || null,
      age,
      country,
      languages: langs,
      languages_other: other.ok ? other.value : null,
      experience: (experience as { value: string }).value,
      availability,
      motivation: (motivation as { value: string }).value,
      notes: notes.ok ? notes.value : null,
      locale: typeof body.locale === "string" && LOCALES.has(body.locale) ? body.locale : "en",
    },
  };
}

// ---------------------------------------------------------------------------
// Email copy. The applicant's message is in the language they used on the
// site; the office copy is in Italian, like every other internal email.
// ---------------------------------------------------------------------------

const ACK: Record<string, {
  subject: string; preheader: string; heading: (n: string) => string; body: string;
  volunteer: string; footnote: string; why: string; place: string;
}> = {
  it: {
    subject: "Abbiamo ricevuto la tua candidatura — Merge Film Festival",
    preheader: "Grazie: la leggiamo con attenzione e ti scriviamo se il tuo profilo è adatto.",
    heading: (n) => `Grazie, ${n}!`,
    body: "Abbiamo ricevuto la tua candidatura per entrare nel team di selezione del Merge Film Festival e la leggeremo con attenzione.<br><br>" +
      "Se il tuo profilo è adatto ti scriviamo per il passo successivo, molto breve: la recensione di un film che ti indichiamo noi.",
    volunteer: "Ti ricordiamo che la selezione è un’attività di <strong>volontariato, non retribuita</strong>. In cambio ricevi il badge per tutti i giorni del festival e l’accesso agli eventi industry, con le occasioni di networking che ne fanno parte.",
    footnote: "Vuoi correggere o aggiungere qualcosa? Rispondi a questa email.",
    why: "Ricevi questa email perché hai inviato una candidatura per il team di selezione del Merge Film Festival.",
    place: "Lugano · Svizzera",
  },
  en: {
    subject: "We have received your application — Merge Film Festival",
    preheader: "Thank you: we will read it carefully and write to you if your profile is a fit.",
    heading: (n) => `Thank you, ${n}!`,
    body: "We have received your application to join the selection team of the Merge Film Festival, and we will read it carefully.<br><br>" +
      "If your profile is a fit, we will write to you about the next step, which is a short one: a review of a film we choose for you.",
    volunteer: "Just to be clear: selecting is <strong>voluntary, unpaid work</strong>. In return you get a badge for every day of the festival and access to the industry events, with the networking that comes with them.",
    footnote: "Want to correct or add something? Just reply to this email.",
    why: "You are receiving this email because you applied to join the selection team of the Merge Film Festival.",
    place: "Lugano · Switzerland",
  },
  fr: {
    subject: "Nous avons bien reçu votre candidature — Merge Film Festival",
    preheader: "Merci : nous la lirons attentivement et vous écrirons si votre profil correspond.",
    heading: (n) => `Merci, ${n} !`,
    body: "Nous avons bien reçu votre candidature pour rejoindre le comité de sélection du Merge Film Festival, et nous la lirons attentivement.<br><br>" +
      "Si votre profil correspond, nous vous écrirons pour l’étape suivante, qui est courte : la critique d’un film que nous choisissons pour vous.",
    volunteer: "Pour que les choses soient claires : la sélection est une activité <strong>bénévole, non rémunérée</strong>. En échange, vous recevez un badge pour tous les jours du festival et l’accès aux événements professionnels, avec le networking qui va avec.",
    footnote: "Vous voulez corriger ou ajouter quelque chose ? Répondez simplement à cet e-mail.",
    why: "Vous recevez cet e-mail parce que vous avez posé votre candidature pour le comité de sélection du Merge Film Festival.",
    place: "Lugano · Suisse",
  },
  de: {
    subject: "Wir haben deine Bewerbung erhalten — Merge Film Festival",
    preheader: "Danke: Wir lesen sie aufmerksam und melden uns, wenn dein Profil passt.",
    heading: (n) => `Danke, ${n}!`,
    body: "Wir haben deine Bewerbung für das Auswahlkomitee des Merge Film Festival erhalten und werden sie aufmerksam lesen.<br><br>" +
      "Wenn dein Profil passt, melden wir uns für den nächsten Schritt, und der ist kurz: eine Kritik zu einem Film, den wir für dich aussuchen.",
    volunteer: "Damit es klar ist: Die Auswahl ist <strong>ehrenamtlich und unbezahlt</strong>. Dafür bekommst du ein Badge für alle Festivaltage und Zugang zu den Industry-Events, samt dem Networking, das dazugehört.",
    footnote: "Möchtest du etwas korrigieren oder ergänzen? Antworte einfach auf diese E-Mail.",
    why: "Du erhältst diese E-Mail, weil du dich für das Auswahlkomitee des Merge Film Festival beworben hast.",
    place: "Lugano · Schweiz",
  },
};

const AVAILABILITY_IT: Record<string, string> = {
  half_day: "Mezza giornata a settimana",
  one_day: "Una giornata a settimana",
  two_days: "Due giornate a settimana",
  three_plus: "Tre o più giornate a settimana",
};

const LOCALE_IT: Record<string, string> = { it: "italiano", en: "inglese", fr: "francese", de: "tedesco" };

function regionName(code: string): string {
  try { return new Intl.DisplayNames(["it"], { type: "region" }).of(code) || code; } catch { return code; }
}
function languageName(code: string): string {
  try { return new Intl.DisplayNames(["it"], { type: "language" }).of(code) || code; } catch { return code; }
}

// Free text from a stranger, going into HTML: escaped first, then line breaks.
function para(s: string): string {
  return esc(s).replace(/\n/g, "<br>");
}

function officeMail(a: Application): { subject: string; html: string } {
  const name = `${a.first_name} ${a.last_name}`;
  const langs = [
    ...a.languages.map(languageName),
    ...(a.languages_other ? [a.languages_other] : []),
  ].join(", ");

  const row = (label: string, value: string) =>
    `<tr><td style="padding:7px 14px 7px 0;vertical-align:top;color:#6b6b75;font-size:13px;white-space:nowrap">${esc(label)}</td>` +
    `<td style="padding:7px 0;vertical-align:top;font-size:14px">${value}</td></tr>`;
  const block = (label: string, value: string) =>
    `<p style="margin:22px 0 6px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#6b6b75">${esc(label)}</p>` +
    `<p style="margin:0;font-size:14.5px;line-height:1.6">${para(value)}</p>`;

  const body =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse">` +
    row("Email", `<a href="mailto:${esc(a.email)}" style="color:#4B2E83">${esc(a.email)}</a>`) +
    row("Telefono", a.phone ? esc(a.phone) : "—") +
    row("Età", String(a.age)) +
    row("Vive in", esc(regionName(a.country))) +
    row("Lingue", esc(langs)) +
    row("Disponibilità", esc(AVAILABILITY_IT[a.availability] || a.availability)) +
    row("Ha scritto in", esc(LOCALE_IT[a.locale] || a.locale)) +
    `</table>` +
    block("Esperienze nel settore", a.experience) +
    block("Perché vuole entrare nel team", a.motivation) +
    (a.notes ? block("Note", a.notes) : "");

  return {
    subject: `Candidatura selezionatore: ${name} (${regionName(a.country)}, ${a.age})`,
    html: layout({
      preheader: `${name} si è candidato/a al team di selezione.`,
      heading: name,
      body,
      footnote: `Rispondi a questa email per scrivere direttamente a ${esc(a.first_name)}: ` +
        `se il profilo è adatto, il passo successivo è la recensione di un film scelto da voi. ` +
        `Rispondi nella sua lingua (${esc(LOCALE_IT[a.locale] || a.locale)}).`,
      locale: "it",
      dates: "Call per selezionatori · edizione " + EDITION,
      why: "Notifica interna: candidatura arrivata dal modulo mergefestival.ch/selectors/.",
    }),
  };
}

function ackMail(a: Application): { subject: string; html: string } {
  const c = ACK[a.locale] || ACK.en;
  return {
    subject: c.subject,
    html: layout({
      preheader: c.preheader,
      heading: c.heading(a.first_name),
      body: `${c.body}<br><br>${c.volunteer}`,
      footnote: esc(c.footnote),
      locale: a.locale,
      dates: c.place,
      why: c.why,
    }),
  };
}

// The page posts the JSON as text/plain. Two reasons: it is a "simple" request,
// so the browser sends no CORS preflight, and secured() caps application/json
// bodies at 16 KB, which three long answers in a non-Latin script can exceed.
// Under text/plain the cap is the 32 KB given below. req.json() does not care.
Deno.serve(secured(async (req) => {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return fail(req, "bad_request", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(req, "bad_request", 400);

  // The honeypot: a field no person can see. A bot fills it, gets the same
  // answer a person would, and nothing is stored or sent.
  if (typeof body.website === "string" && body.website.trim()) return json(req, { ok: true });

  const { app, bad } = validate(body);
  if (!app) return json(req, { ok: false, error: "invalid", fields: bad }, 400);

  // A double tap or a resend after a slow network: the same address within ten
  // minutes is the same application, not a new one, and gets no second email.
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data: recent } = await db()
    .from("selector_applications")
    .select("id")
    .eq("email", app.email)
    .eq("edition", EDITION)
    .gte("created_at", since)
    .limit(1);
  if (recent && recent.length) return json(req, { ok: true });

  const { data: row, error } = await db()
    .from("selector_applications")
    .insert({ ...app, edition: EDITION })
    .select("id")
    .single();
  if (error || !row) return fail(req, "server_error", 500, error?.message);

  // The application is safe in the database from here on: a mail that fails is
  // logged, not reported back as a failed application.
  const office = officeMail(app);
  const ack = ackMail(app);
  const results = await Promise.allSettled([
    sendMail({ to: env.mailReviewTo, subject: office.subject, html: office.html, replyTo: app.email, idempotencyKey: `selector-${row.id}-office` }),
    sendMail({ to: app.email, subject: ack.subject, html: ack.html, replyTo: env.mailReviewTo, idempotencyKey: `selector-${row.id}-ack` }),
  ]);
  results.forEach((r, i) => {
    if (r.status === "rejected") console.error(`selector-apply: ${i ? "ack" : "office"} mail failed`, String(r.reason));
  });

  return json(req, { ok: true });
}, { scope: "selector-apply", methods: ["POST"], maxBytes: 32_768, limit: 4, globalLimit: 60 }));
