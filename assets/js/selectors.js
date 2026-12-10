/* ============================================================
   Merge Film Festival — call for selectors (/selectors/)

   Builds the country and phone-prefix lists in the visitor's language,
   checks the form, and posts it to the `selector-apply` edge function,
   which stores the application and mails the office and the applicant.

   The JSON goes out as text/plain: a "simple" request needs no CORS
   preflight, and the function reads the body as JSON whatever it is called.
   ============================================================ */
(function () {
  "use strict";

  var ENDPOINT = "https://luciaehqndzdeszdktzp.supabase.co/functions/v1/selector-apply";

  // ISO 3166-1 alpha-2 and international calling code. Names come from
  // Intl.DisplayNames in the page's language, so the list stays one list.
  var DIAL = (
    "AF93 AL355 DZ213 AS1 AD376 AO244 AI1 AG1 AR54 AM374 AW297 AU61 AT43 AZ994 BS1 BH973 BD880 " +
    "BB1 BY375 BE32 BZ501 BJ229 BM1 BT975 BO591 BA387 BW267 BR55 BN673 BG359 BF226 BI257 KH855 " +
    "CM237 CA1 CV238 KY1 CF236 TD235 CL56 CN86 CO57 KM269 CG242 CD243 CK682 CR506 CI225 HR385 " +
    "CU53 CW599 CY357 CZ420 DK45 DJ253 DM1 DO1 EC593 EG20 SV503 GQ240 ER291 EE372 SZ268 ET251 " +
    "FO298 FJ679 FI358 FR33 GF594 PF689 GA241 GM220 GE995 DE49 GH233 GI350 GR30 GL299 GD1 GP590 " +
    "GU1 GT502 GG44 GN224 GW245 GY592 HT509 HN504 HK852 HU36 IS354 IN91 ID62 IR98 IQ964 IE353 " +
    "IM44 IL972 IT39 JM1 JP81 JE44 JO962 KZ7 KE254 KI686 XK383 KW965 KG996 LA856 LV371 LB961 " +
    "LS266 LR231 LY218 LI423 LT370 LU352 MO853 MG261 MW265 MY60 MV960 ML223 MT356 MH692 MQ596 " +
    "MR222 MU230 YT262 MX52 FM691 MD373 MC377 MN976 ME382 MS1 MA212 MZ258 MM95 NA264 NR674 " +
    "NP977 NL31 NC687 NZ64 NI505 NE227 NG234 KP850 MK389 NO47 OM968 PK92 PW680 PS970 PA507 " +
    "PG675 PY595 PE51 PH63 PL48 PT351 PR1 QA974 RE262 RO40 RU7 RW250 KN1 LC1 VC1 WS685 SM378 " +
    "ST239 SA966 SN221 RS381 SC248 SL232 SG65 SX1 SK421 SI386 SB677 SO252 ZA27 KR82 SS211 ES34 " +
    "LK94 SD249 SR597 SE46 CH41 SY963 TW886 TJ992 TZ255 TH66 TL670 TG228 TO676 TT1 TN216 TR90 " +
    "TM993 TC1 TV688 UG256 UA380 AE971 GB44 US1 UY598 UZ998 VU678 VA39 VE58 VN84 VG1 VI1 YE967 " +
    "ZM260 ZW263"
  ).split(" ").map(function (s) { return { code: s.slice(0, 2), dial: s.slice(2) }; });
  var DIAL_BY_CODE = {};
  DIAL.forEach(function (c) { DIAL_BY_CODE[c.code] = c.dial; });

  var DEFAULT_CC = "CH";
  // Same rule as name() in the edge function: some letter, no links or markup.
  function NAME_OK(s) {
    return !!s && /\p{L}/u.test(s) && !/[<>@\/\\{}\[\]|=_*#$%^~`]|https?:|www\./i.test(s);
  }
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  var form = document.getElementById("selForm");
  if (!form) return;
  var done = document.querySelector("[data-done]");
  var statusEl = form.querySelector("[data-status]");
  var submitBtn = form.querySelector("[data-submit]");
  var countrySel = form.elements.country;
  var ccSel = form.elements.phone_cc;
  var ccTouched = false;

  function lang() { return document.documentElement.dataset.lang || "en"; }
  function t(key) {
    var I = window.MFF_I18N || {};
    var d = (I[lang()] && I[lang()].sel) || {};
    var en = (I.en && I.en.sel) || {};
    return d[key] != null ? d[key] : (en[key] != null ? en[key] : key);
  }

  // A regional-indicator flag. Windows shows the two letters instead, which
  // still reads fine next to the prefix.
  function flag(code) {
    return String.fromCodePoint(0x1F1E6 + code.charCodeAt(0) - 65, 0x1F1E6 + code.charCodeAt(1) - 65);
  }

  function regionNames(l) {
    try { return new Intl.DisplayNames([l], { type: "region" }); } catch (e) { return null; }
  }

  function sortedCountries(l) {
    var names = regionNames(l);
    var list = DIAL.map(function (c) {
      return { code: c.code, dial: c.dial, name: (names && names.of(c.code)) || c.code };
    });
    list.sort(function (a, b) { return a.name.localeCompare(b.name, l); });
    return list;
  }

  // Both selects are rebuilt in the new language, keeping what was chosen.
  function buildLists() {
    var l = lang();
    var list = sortedCountries(l);
    var keepCountry = countrySel.value;
    var keepCc = ccSel.value || DEFAULT_CC;

    var pick = document.createElement("option");
    pick.value = "";
    pick.textContent = t("fCountryPick");
    pick.disabled = true;
    countrySel.textContent = "";
    countrySel.appendChild(pick);
    list.forEach(function (c) {
      var o = document.createElement("option");
      o.value = c.code;
      o.textContent = c.name;
      countrySel.appendChild(o);
    });
    countrySel.value = keepCountry;
    if (!countrySel.value) pick.selected = true;

    ccSel.textContent = "";
    list.forEach(function (c) {
      var o = document.createElement("option");
      o.value = c.code;
      // Prefix first: it is what stays visible in the narrow closed select.
      o.textContent = flag(c.code) + " +" + c.dial + "  " + c.name;
      ccSel.appendChild(o);
    });
    ccSel.value = keepCc;
  }

  countrySel.addEventListener("change", function () {
    // The prefix follows the country until the visitor picks one themselves.
    if (!ccTouched && DIAL_BY_CODE[countrySel.value]) ccSel.value = countrySel.value;
    clearError("country");
  });
  ccSel.addEventListener("change", function () { ccTouched = true; });

  // ---- errors --------------------------------------------------------------

  function fieldBox(name) { return form.querySelector('[data-field="' + name + '"]'); }

  function errText(p) {
    var max = p.getAttribute("data-max");
    return t(p.getAttribute("data-err")).replace("{max}", max || "");
  }

  function setError(name, msg) {
    var box = fieldBox(name);
    if (!box) return;
    box.classList.add("is-invalid");
    var p = box.querySelector(".sel-err");
    if (!p) {
      p = document.createElement("p");
      p.className = "sel-err";
      box.appendChild(p);
    }
    p.setAttribute("data-err", msg.key);
    if (msg.max) p.setAttribute("data-max", msg.max); else p.removeAttribute("data-max");
    p.textContent = errText(p);
    Array.prototype.forEach.call(box.querySelectorAll("input, select, textarea"), function (el) {
      el.setAttribute("aria-invalid", "true");
    });
  }

  function clearError(name) {
    var box = fieldBox(name);
    if (!box || !box.classList.contains("is-invalid")) return;
    box.classList.remove("is-invalid");
    var p = box.querySelector(".sel-err");
    if (p) p.remove();
    Array.prototype.forEach.call(box.querySelectorAll("[aria-invalid]"), function (el) {
      el.removeAttribute("aria-invalid");
    });
  }

  form.addEventListener("input", function (e) {
    var box = e.target.closest && e.target.closest("[data-field]");
    if (box) clearError(box.getAttribute("data-field"));
  });
  form.addEventListener("change", function (e) {
    var box = e.target.closest && e.target.closest("[data-field]");
    if (box) clearError(box.getAttribute("data-field"));
  });

  var MSG = {
    first_name: "eName", last_name: "eName", email: "eEmail", phone: "ePhone",
    age: "eAge", country: "eCountry", languages: "eLangs", experience: "eRequired",
    availability: "eTime", motivation: "eRequired", notes: "eRequired", consent: "eConsent",
  };

  // ---- word limits -----------------------------------------------------------
  // The same numbers as MAX_WORDS in the edge function, which has the last word.

  function words(s) {
    var t = (s || "").trim();
    return t ? t.split(/\s+/).length : 0;
  }

  var counted = Array.prototype.slice.call(form.querySelectorAll("textarea[data-max-words]"));

  function limit(name) {
    var ta = form.querySelector('textarea[name="' + name + '"][data-max-words]');
    return ta ? Number(ta.getAttribute("data-max-words")) : Infinity;
  }

  function updateCount(ta) {
    var max = Number(ta.getAttribute("data-max-words"));
    var n = words(ta.value);
    var p = ta._count;
    p.textContent = t("wordCount").replace("{n}", n).replace("{max}", max);
    p.classList.toggle("is-over", n > max);
  }

  counted.forEach(function (ta) {
    var p = document.createElement("p");
    p.className = "sel-count";
    ta._count = p;
    ta.insertAdjacentElement("afterend", p);
    ta.addEventListener("input", function () { updateCount(ta); });
  });

  // Which message a field gets: an over-long answer is told its limit, not
  // that it is missing.
  function messageFor(name) {
    var ta = form.querySelector('textarea[name="' + name + '"][data-max-words]');
    if (ta && ta.value.trim()) return { key: "eWords", max: ta.getAttribute("data-max-words") };
    // A name that is there but refused gets its own message; a missing one is just missing.
    if ((name === "first_name" || name === "last_name") && !val(name)) return { key: "eRequired" };
    return { key: MSG[name] || "eRequired" };
  }

  function setStatus(key, kind) {
    statusEl.className = "form__status" + (kind ? " is-" + kind : "");
    statusEl.setAttribute("data-msg", key || "");
    statusEl.textContent = key ? t(key) : "";
  }

  // ---- reading and checking ------------------------------------------------

  function val(name) { return (form.elements[name].value || "").trim(); }

  function payload() {
    var langs = Array.prototype.filter.call(form.querySelectorAll('input[name="languages"]'), function (i) {
      return i.checked;
    }).map(function (i) { return i.value; });
    var avail = form.querySelector('input[name="availability"]:checked');
    return {
      first_name: val("first_name"),
      last_name: val("last_name"),
      email: val("email"),
      phone_cc: "+" + (DIAL_BY_CODE[ccSel.value] || DIAL_BY_CODE[DEFAULT_CC]),
      phone: val("phone"),
      age: Number(val("age")),
      country: countrySel.value,
      languages: langs,
      languages_other: val("languages_other"),
      experience: val("experience"),
      availability: avail ? avail.value : "",
      motivation: val("motivation"),
      notes: val("notes"),
      volunteer: form.elements.volunteer.checked,
      privacy: form.elements.privacy.checked,
      website: val("website"),
      locale: lang(),
    };
  }

  function check(p) {
    var bad = [];
    if (!NAME_OK(p.first_name)) bad.push("first_name");
    if (!NAME_OK(p.last_name)) bad.push("last_name");
    if (!EMAIL_RE.test(p.email)) bad.push("email");
    if (p.phone) {
      var digits = p.phone.replace(/\D/g, "");
      if (digits.length < 4 || digits.length > 15) bad.push("phone");
    }
    if (!Number.isInteger(p.age) || p.age < 14 || p.age > 99) bad.push("age");
    if (!p.country) bad.push("country");
    if (!p.languages.length && !p.languages_other) bad.push("languages");
    if (!p.experience || words(p.experience) > limit("experience")) bad.push("experience");
    if (!p.availability) bad.push("availability");
    if (!p.motivation || words(p.motivation) > limit("motivation")) bad.push("motivation");
    if (words(p.notes) > limit("notes")) bad.push("notes");
    if (!p.volunteer || !p.privacy) bad.push("consent");
    return bad;
  }

  function showErrors(bad) {
    bad.forEach(function (name) { setError(name, messageFor(name)); });
    setStatus("stFix", "err");
    var first = fieldBox(bad[0]);
    if (first) {
      first.scrollIntoView({ behavior: "smooth", block: "center" });
      var input = first.querySelector("input:not([type=hidden]), select, textarea");
      if (input) input.focus({ preventScroll: true });
    }
  }

  // ---- sending ---------------------------------------------------------------

  var sending = false;

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (sending) return;
    Array.prototype.forEach.call(form.querySelectorAll("[data-field].is-invalid"), function (b) {
      clearError(b.getAttribute("data-field"));
    });

    var p = payload();
    var bad = check(p);
    if (bad.length) { showErrors(bad); return; }

    sending = true;
    submitBtn.disabled = true;
    setStatus("stSending");

    fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(p),
    })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          return { status: r.status, body: body };
        });
      })
      .then(function (res) {
        if (res.status === 200 && res.body.ok) { success(p); return; }
        if (res.status === 400 && res.body.error === "invalid" && res.body.fields && res.body.fields.length) {
          showErrors(res.body.fields);
          return;
        }
        setStatus(res.status === 429 ? "stRate" : "stErr", "err");
      })
      .catch(function () { setStatus("stNet", "err"); })
      .then(function () {
        sending = false;
        submitBtn.disabled = false;
      });
  });

  var sentTo = null;

  function fillDone() {
    if (!sentTo) return;
    var body = done.querySelector("[data-done-body]");
    body.textContent = t("doneBody").replace("{name}", sentTo.first_name).replace("{email}", sentTo.email);
  }

  function success(p) {
    sentTo = { first_name: p.first_name, email: p.email };
    form.hidden = true;
    done.hidden = false;
    fillDone();
    done.scrollIntoView({ behavior: "smooth", block: "center" });
    done.focus({ preventScroll: true });
  }

  // ---- language changes ------------------------------------------------------

  function relabel() {
    buildLists();
    // Messages already on screen follow the language too.
    Array.prototype.forEach.call(form.querySelectorAll(".sel-err[data-err]"), function (p) {
      p.textContent = errText(p);
    });
    counted.forEach(updateCount);
    var msg = statusEl.getAttribute("data-msg");
    if (msg) statusEl.textContent = t(msg);
    fillDone();
  }

  var previous = window.onLangApplied;
  window.onLangApplied = function (l) {
    if (typeof previous === "function") previous(l);
    relabel();
  };

  if (window.MFF_READY) relabel();
  else window.addEventListener("mff:ready", relabel, { once: true });
})();
