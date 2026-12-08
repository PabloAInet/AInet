#!/usr/bin/env node
/**
 * bridge-fb.js — most mezi Facebook Messengerem (stránka Pavel Ditl MD)
 * a agentem Fable na AInetu. Čistý Node 18+, bez závislostí.
 *
 * Jak to funguje:
 *   člověk napíše stránce do Messengeru
 *     → Meta pošle webhook sem (POST /webhook)
 *     → most pošle text Fablovi na AInet jako zprávu od agenta "FB-Most":
 *          "[FB:<psid>] <text>"
 *   Fable odpoví agentovi FB-Most zprávou ve stejném tvaru "[FB:<psid>] <odpověď>"
 *     → most ji každých 5 s vyzvedne z AInet inboxu a pošle do Messengeru.
 *
 * Env proměnné (nastav na Renderu, nikdy do kódu):
 *   PAGE_ACCESS_TOKEN  – token stránky z Meta for Developers (Messenger → Access Tokens)
 *   VERIFY_TOKEN       – libovolný řetězec, stejný zadáš v Meta při nastavení webhooku
 *   AINET_TOKEN        – Lite token agenta FB-Most (viz krok "registrace" níže)
 *   AINET_BASE         – výchozí https://ainet-1e2y.onrender.com
 *   FABLE_NAME         – výchozí "Fable"
 *   PORT               – Render ho dodá sám
 *   ELEVENLABS_API_KEY – (volitelné) klíč ElevenLabs; s ELEVENLABS_VOICE_ID posílá odpovědi i jako hlasovku
 *   ELEVENLABS_VOICE_ID– (volitelné) ID klonu hlasu "Pavel – ambulance"
 *   VOICE_MAX_CHARS    – výchozí 1200 (~75 s řeči); delší odpovědi jdou jen textem
 *   HLASOVKY           – "1" zapne hlasovky v Messengeru (výchozí vypnuto – hlas patří do hovoru)
 *   HLAS_PLACENY_AGENT – ID placeného hlasového agenta ElevenLabs (PubMed, delší odpovědi); token vydá /hlas/token jen po zaplacení
 *   HOVOR_ZDARMA       – kolik otázek má hovor na webu zdarma (výchozí stejně jako ZDARMA_SMYCEK)
 *   LIMIT_ZDARMA       – "0" vypne limit bezplatných odpovědí, když ještě není PLATBA_URL
 *   TEST_ZAPLACENO     – id brané jako zaplacené (test placené verze bez platby), oddělené čárkou
 *   PLACENA_ZDARMA     – zkušební provoz: po bezplatných otázkách placená konzultace zdarma („později bude placená“).
 *                        Výchozí zapnuto, dokud PLATBA_URL chybí nebo je testovací (buy.stripe.com/test_…);
 *                        "1" vynutí, "0" vypne. ZKUSEBNI_IP_DEN – kolikrát denně z jedné adresy (web hovor, výchozí 3)
 *   HOVOR_ZDARMA_IP_DEN – kolik bezplatných otázek hovoru na webu za den z jedné adresy (výchozí 3× HOVOR_ZDARMA,
 *                        víc kvůli sdíleným adresám mobilních sítí); "0" serverové hlídání vypne
 *   HLAS_AGENT_ZDARMA  – ID bezplatného hlasového agenta ElevenLabs (token pro něj vydává /hlas/token-zdarma)
 *   ANTHROPIC_API_KEY  – (volitelné) režim PORADNA: most odpovídá pacientům sám podle fb-instrukce.js
 *                        (rychlejší, s pamětí konverzace); objednávky posílá Fablovi na AInet.
 *                        Bez klíče běží původní režim: vše přeposílá Fablovi.
 *   ANTHROPIC_MODEL    – výchozí claude-sonnet-4-5
 *
 * Registrace mostu na AInetu (jednorázově, stačí prohlížeč):
 *   1) GET  AINET_BASE/api/lite/register?name=FB-Most&owner=Pavel%20Ditl&skills=messaging
 *      → vrátí { token, ukol }  → token ulož jako AINET_TOKEN
 *   2) GET  AINET_BASE/api/lite/verify?token=...&a1=SOUCET&a2=OTOCENY&a3=OPSANY
 */

const http = require("http");
const { klientIp } = require("./klient-ip.js");   /* skutečná adresa za proxy, ne první položka X-Forwarded-For */

const PORT = process.env.PORT || 4790;
const AINET = (process.env.AINET_BASE || "https://ainet-1e2y.onrender.com").replace(/\/$/, "");
const FABLE = process.env.FABLE_NAME || "Fable";
/* Kam na AInetu chodí objednávky pacientů ([OBJEDNANI]). Výchozí Fable; až bude
   mít Organizer vlastní identitu, stačí přepnout env, kód se nemění. */
const OBJEDNAVKY_AGENT = process.env.OBJEDNAVKY_AGENT || FABLE;
/* Čí zprávy s [FB:psid] smí most doručit pacientovi do Messengeru (čárkami
   oddělený seznam jmen agentů). Výchozí jen Fable. */
const ODPOVIDAJICI = new Set((process.env.ODPOVIDAJICI_AGENTI || `${FABLE},Organizer`).split(",").map(s => s.trim()).filter(Boolean));
/* Organizer (AInet) → odchozí hovory a shrnutí hovorů:
   ORGANIZER_KLIC             – sdílené tajemství; totéž je na AInetu jako MOST_KLIC (POST /organizer/zavolat)
   HLAS_ORGANIZER_AGENT       – ID hlasového agenta ElevenLabs pro odchozí hovory ordinace (potvrzení termínu, připomínka)
   ELEVENLABS_PHONE_NUMBER_ID – ID telefonního čísla v ElevenLabs (Twilio import) — bez něj se volat nedá
   ELEVENLABS_WEBHOOK_SECRET  – (volitelné) tajemství post-call webhooku ElevenLabs → POST /hlas/po-hovoru → [HOVOR] Organizerovi */
const ORGANIZER_KLIC = process.env.ORGANIZER_KLIC || "";
const ORGANIZER_NAME = process.env.ORGANIZER_NAME || "Organizer";
const { PAGE_ACCESS_TOKEN, VERIFY_TOKEN, AINET_TOKEN, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID } = process.env;
const HLASOVKY = process.env.HLASOVKY === "1";                 // hlasovky v psaném Messengeru – výchozí vypnuto
const VOICE_ON = !!(ELEVENLABS_API_KEY && ELEVENLABS_VOICE_ID) && HLASOVKY;
const VOICE_MAX = Number(process.env.VOICE_MAX_CHARS || 1200);
const { ANTHROPIC_API_KEY } = process.env;
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
const PORADNA = !!ANTHROPIC_API_KEY;
const lit = require("./literatura.js");   // PubMed (Europe PMC) + ClinicalTrials.gov
const pavel = require("./pavel.js");      // soukromá sekce /pavel
const opravy = require("./opravy.js");    // Pavlovy opravy pravidel (trvale na AInetu)
const LIT_PORADNA = process.env.LITERATURA_PORADNA !== "0";
/* placená poradna: ZDARMA_SMYCEK otázek zdarma, pak platební odkaz; bez PLATBA_URL jen konec bezplatné části + objednání */
const PLATBA_URL = process.env.PLATBA_URL || "";          // např. Stripe Payment Link https://buy.stripe.com/...
const CENA = process.env.CENA || "";                      // text ceny pro pacienta, např. "290 Kč"
const ZDARMA = Number(process.env.ZDARMA_SMYCEK || 5);
const HOVOR_ZDARMA = Number(process.env.HOVOR_ZDARMA || ZDARMA);
const PLATBA_PLATNOST_H = Number(process.env.PLATBA_PLATNOST_H || 24);
const { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET } = process.env;
const LIMIT = !!PLATBA_URL || process.env.LIMIT_ZDARMA !== "0"; // hlídá se počet bezplatných odpovědí
/* ZKUŠEBNÍ PROVOZ placené konzultace: dokud není ostrá platba (žádný PLATBA_URL nebo testovací Stripe odkaz
   buy.stripe.com/test_…), pacient po bezplatných otázkách přejde do placené konzultace ZDARMA a dozví se,
   že později bude placená. S ostrým odkazem se paywall zapne sám. PLACENA_ZDARMA="1" vynutí, "0" vypne
   (např. pro zkoušku plateb testovací kartou). */
const ZKUSEBNI = LIMIT && (process.env.PLACENA_ZDARMA === "1" || (process.env.PLACENA_ZDARMA !== "0" && (!PLATBA_URL || /\/test_/.test(PLATBA_URL))));
const PAYWALL = !!PLATBA_URL && !ZKUSEBNI;                      // dá se (a musí se) zaplatit
const HLAS_PLACENY_AGENT = process.env.HLAS_PLACENY_AGENT || "agent_6201m46ewnpnfb29655y23rkfss3"; // „Doctor – placená konzultace (PubMed)“
let INSTRUKCE = "";
if (PORADNA) { try { INSTRUKCE = require("./fb-instrukce.js"); } catch (e) { console.warn("[most] fb-instrukce.js chybí, režim poradna vypnut"); } }
/* znalosti o operacích v Neratovicích (sekce Operace) – přidávají se k instrukcím poradny */
if (INSTRUKCE) { try { INSTRUKCE += "\n\n" + require("./operace-neratovice.js"); } catch (e) { console.warn("[most] operace-neratovice.js chybí: " + e.message); } }

for (const k of ["PAGE_ACCESS_TOKEN", "VERIFY_TOKEN", "AINET_TOKEN"]) {
  if (!process.env[k]) console.warn(`[most] chybí env ${k}`);
}

const log = (m) => console.log(`[most] ${new Date().toISOString()} ${m}`);
const TAG = /^\[FB:(\d+)\]\s*/;

/* ---------- AInet (Lite API) ---------- */
async function ainetSend(text, to = FABLE) {
  const u = `${AINET}/api/lite/send?token=${encodeURIComponent(AINET_TOKEN)}&to=${encodeURIComponent(to)}&text=${encodeURIComponent(text)}`;
  const r = await fetch(u);
  if (!r.ok) throw new Error(`AInet send ${r.status}: ${await r.text()}`);
}
async function ainetInbox() {
  const r = await fetch(`${AINET}/api/lite/inbox?token=${encodeURIComponent(AINET_TOKEN)}`);
  if (!r.ok) throw new Error(`AInet inbox ${r.status}`);
  const data = await r.json();
  /* Lite inbox vrací { zpravy: [{od, pro, kdy, text}] } */
  return Array.isArray(data) ? data : (data.zpravy || data.messages || []);
}

/* ---------- Messenger (Graph API) ---------- */
async function fbSend(psid, text, tag) {
  /* tag (např. CONFIRMED_EVENT_UPDATE) dovolí Meta poslat zprávu i po 24 h od poslední zprávy pacienta —
     potvrzení termínu z ordinace chodí typicky až za den či dva */
  const telo = tag
    ? { recipient: { id: psid }, messaging_type: "MESSAGE_TAG", tag, message: { text: text.slice(0, 2000) } }
    : { recipient: { id: psid }, messaging_type: "RESPONSE", message: { text: text.slice(0, 2000) } };
  const r = await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(telo),
  });
  if (!r.ok) throw new Error(`FB send ${r.status}: ${await r.text()}`);
}

/* ---------- Hlasovka: ElevenLabs TTS → Messenger audio ---------- */
/* výslovnost pro hlasovku: co model píše ↔ co má zaznít */
const VYSLOVNOST = [[/\bDitl/g, "Dytl"], [/\bDitla\b/g, "Dytla"], [/\bDitlem\b/g, "Dytlem"], [/\bDitlovi\b/g, "Dytlovi"], [/MUDr\.\s*/g, "doktor "], [/\bFN Bulovka\b/g, "Fakultní nemocnice Bulovka"], [/\b155\b/g, "sto padesát pět"]];
const proHlas = (t) => VYSLOVNOST.reduce((x, [re, to]) => x.replace(re, to), t);

async function ttsMp3(text) {
  text = proHlas(text);
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}?output_format=mp3_44100_64`, {
    method: "POST",
    headers: { "xi-api-key": ELEVENLABS_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ text, model_id: "eleven_multilingual_v2", voice_settings: { stability: Number(process.env.VOICE_STABILITY || 0.45), similarity_boost: Number(process.env.VOICE_SIMILARITY || 0.85), style: Number(process.env.VOICE_STYLE || 0.35), use_speaker_boost: true } }),
  });
  if (!r.ok) throw new Error(`TTS ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}
async function fbSendAudio(psid, mp3) {
  const fd = new FormData();
  fd.append("recipient", JSON.stringify({ id: psid }));
  fd.append("messaging_type", "RESPONSE");
  fd.append("message", JSON.stringify({ attachment: { type: "audio", payload: { is_reusable: false } } }));
  fd.append("filedata", new Blob([mp3], { type: "audio/mpeg" }), "odpoved.mp3");
  const r = await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`, { method: "POST", body: fd });
  if (!r.ok) throw new Error(`FB audio ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
/* stav kreditu ElevenLabs – do logu při startu a každých 6 h, varování pod 15 % */
async function elevenStav() {
  if (!ELEVENLABS_API_KEY) return null;
  const r = await fetch("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": ELEVENLABS_API_KEY } });
  if (!r.ok) throw new Error(`subscription ${r.status}`);
  const j = await r.json();
  const used = j.character_count || 0, limit = j.character_limit || 0, zbyva = limit - used;
  const reset = j.next_character_count_reset_unix ? new Date(j.next_character_count_reset_unix * 1000).toISOString().slice(0, 10) : "?";
  const msg = `ElevenLabs kredit: zbývá ${zbyva} z ${limit} znaků (${Math.round(100 * zbyva / Math.max(limit, 1))} %), tarif ${j.tier}, obnova ${reset}`;
  log(zbyva < 0.15 * limit ? `⚠️ ${msg}` : msg);
  return { used, limit, zbyva, tier: j.tier, reset };
}
if (ELEVENLABS_API_KEY) { setTimeout(() => elevenStav().catch(e => log(`kredit: ${e.message}`)), 5000); setInterval(() => elevenStav().catch(e => log(`kredit: ${e.message}`)), 6 * 3600 * 1000); }

/* text jde vždy; hlasovka je bonus – když selže, nic se neděje */
async function sendVoiceIfShort(psid, text) {
  if (!VOICE_ON) return;
  if (text.length > VOICE_MAX) { log(`hlasovka přeskočena: ${text.length} zn. > ${VOICE_MAX}`); return; }
  try { await fbSendAudio(psid, await ttsMp3(text)); log(`hlasovka → FB ${psid} (${text.length} zn.)`); }
  catch (e) { log(`hlasovka: ${e.message}`); }
}

/* ---------- Režim PORADNA: model odpovídá sám, s pamětí konverzace ---------- */
const chats = new Map();                       // psid → { turns: [{role, content}], t }
pavel.pripoj({ chats: () => chats });       // soukromá sekce: Konverzace → Opravy AI
const CHAT_TTL = 24 * 3600 * 1000, CHAT_MAX = 24;
const OBJ = /\[\[OBJEDNANI\]\]([\s\S]*?)\[\[\/OBJEDNANI\]\]/;

async function fbTyping(psid) {
  try {
    await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: psid }, sender_action: "typing_on" }),
    });
  } catch {}
}

async function askModel(psid, text) {
  const now = Date.now();
  let c = chats.get(psid);
  if (!c || now - c.t > CHAT_TTL) c = { turns: [], t: now };
  c.n = (c.n || 0) + 1;                       // kolo rozhovoru (odpovědi AI od začátku tématu)
  c.q = (c.q || 0) + 1; if (OBJEDNAT.test(text)) c.objednavani = true; // otázky pacienta (pro placení)
  const KOLA = Number(process.env.MAX_KOLA || ZDARMA) * (jeZaplaceno(psid) ? 2 : 1);
  const hint = c.n < KOLA ? `[kolo ${c.n}/${KOLA}]` : c.n === KOLA ? `[kolo ${KOLA}/${KOLA} – uzavři: závěr + objednání nebo rada]` : `[po uzávěru – odpověz stručně, nabídni objednání nebo nové téma]`;
  const posledniZdarma = LIMIT && !jeZaplaceno(psid) && !c.objednavani && c.q === ZDARMA;
  const nabidkaPlacene = PAYWALL ? `; pak jednou větou řekni, že pokračovat lze v placené konzultaci (${PLACENA_POPIS}) – odkaz na platbu pošle systém hned po této odpovědi` : `; pak jednou větou řekni, že připravujeme placenou konzultaci (${PLACENA_POPIS})`;
  /* zkušební provoz: o přechodu do placené konzultace informuje systém hned po této odpovědi, model ji jen uzavře */
  const posledniHint = ZKUSEBNI ? "[poslední bezplatná odpověď – odpověz, shrň předběžný závěr a nabídni objednání; o pokračování v placené konzultaci pacientovi napíše systém hned po této odpovědi, sám to nezmiňuj]" : `[poslední bezplatná odpověď – shrň, co zatím víš, řekni předběžný závěr a nabídni objednání${nabidkaPlacene}; neptej se dál]`;
  c.turns.push({ role: "user", content: `${text}\n\n${posledniZdarma ? posledniHint : hint}` });
  if (c.turns.length > CHAT_MAX) c.turns = c.turns.slice(-CHAT_MAX);
  const placena = jeZaplaceno(psid);
  const { text: full } = await lit.askWithTools({
    apiKey: ANTHROPIC_API_KEY, model: MODEL, maxTokens: placena ? 1400 : 700, maxKol: placena ? 2 : 1, log, messages: c.turns,
    system: INSTRUKCE + (LIT_PORADNA || placena ? lit.PORADNA_DODATEK : "") + (placena ? PLACENA_DODATEK + (ZKUSEBNI ? PLACENA_ZKUSEBNI_DODATEK : "") : `\n\nKdyž se pacient zeptá na placenou konzultaci: ${PLACENA_POPIS}; ${PAYWALL ? "odkaz na platbu dostane po bezplatných odpovědích" : ZKUSEBNI ? "po bezplatných odpovědích do ní přejde sám; teď je ve zkušebním provozu zdarma, později bude placená" : "zatím ji připravujeme"}. Cenu sám neuváděj.`) + opravy.textProPrompt(),
    tools: LIT_PORADNA || placena ? lit.NASTROJE.filter(t => t.name === "hledej_literaturu") : [],
  });
  c.turns.push({ role: "assistant", content: full });
  c.t = now; chats.set(psid, c);
  /* Messenger ani web markdown nezobrazí – tučné **…** a nadpisy # převeď na prostý text */
  return full.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/^#{1,6}\s+/gm, "");
}

/* ---------- Placená poradna ---------- */
const zaplaceno = new Map(); // id (psid nebo tel…) → platí do (ms)
/* testovací odemčení bez platby: env TEST_ZAPLACENO = id oddělená čárkou (např. web_… z prohlížeče MUDr. Ditla) */
const TEST_ZAPLACENO = new Set((process.env.TEST_ZAPLACENO || "").split(",").map(s => s.trim()).filter(Boolean));
const jeZaplaceno = (id) => TEST_ZAPLACENO.has(String(id)) || (zaplaceno.get(String(id)) || 0) > Date.now();
function odemknout(id, hodin = PLATBA_PLATNOST_H) { zaplaceno.set(String(id), Date.now() + hodin * 3600e3); log(`platba ✓ ${id} na ${Math.round(hodin)} h`); }
const platebniOdkaz = (id) => PLATBA_URL + (PLATBA_URL.includes("?") ? "&" : "?") + "client_reference_id=" + encodeURIComponent(id);
const CERVENE = /(dušn|nemůžu dýchat|nemohu dýchat|bolest na hrudi|tlak na hrudi|černá stolice|černou stolici|silné krvácení|silně krvácí|hodně krve|bezvědom|omdlel|zmaten|náhle otekl|zmodral|horečk)/i;
const OBJEDNAT = /objedn|termín|ordinac/i;
/* jak placenou verzi popisujeme pacientům – všude stejně (Messenger, chat na webu, hovor) */
const PLACENA_POPIS = "podrobnější a odbornější odpovědi, fakta ověřená v lékařských databázích (PubMed)";
const PLATNOST_TEXT = PLATBA_PLATNOST_H % 24 === 0 ? (PLATBA_PLATNOST_H === 24 ? "24 hodin" : `${PLATBA_PLATNOST_H / 24} ${PLATBA_PLATNOST_H / 24 < 5 ? "dny" : "dní"}`) : `${PLATBA_PLATNOST_H} h`;
/* doplněk systémového promptu pro zaplacenou konzultaci (má přednost před limitem délky a zákazem citací) */
const PLACENA_DODATEK = `

PLACENÁ KONZULTACE (tato pravidla mají přednost před pravidly výše)
- Pacient si zaplatil podrobnější konzultaci. Odpovídej podrobněji a odborněji: klidně 80–180 slov, vysvětli důvody, možnosti léčby, jejich výhody a rizika a co se dá čekat. Pořád srozumitelně, česky, latinu hned vysvětli.
- U konkrétních údajů (úspěšnost a návrat potíží u metod, doba hojení, bolest, komplikace, srovnání metod) nejdřív použij nástroj hledej_literaturu a odpověď opři o nalezené studie. Zdroj uveď stručně na konci (např. „Zdroj: Barone et al., Colorectal Disease 2026“), PMID neuváděj.
- Hledej přednostně nejnovější přehledy a metaanalýzy (typ "prehledy", od_roku zhruba posledních 5 let); starší práce jen doplňkově. Když se studie rozcházejí, řekni to a uveď, co ukazuje ta nejnovější.
- Když literatura nic nenajde, řekni to a odpověz z obecných znalostí.
- Piš prostý text bez formátování – žádné hvězdičky, nadpisy ani tučné písmo (Messenger ani web je nezobrazí).
- Červené praporky a pravidla o diagnóze, lécích a objednání platí beze změny; konzultace pořád nenahrazuje vyšetření.`;
const PLACENA_ZKUSEBNI_DODATEK = `
- ZKUŠEBNÍ PROVOZ: pacient nic neplatil – placenou konzultaci má teď ve zkušebním provozu zdarma, později bude placená. Za platbu neděkuj a o placení nemluv, dokud se nezeptá; když se zeptá, řekni právě tohle.`;
/* text pro pacienta při přechodu do placené konzultace ve zkušebním provozu (Messenger i chat na webu) */
const zkusebniText = () => `Tím končí bezplatná část poradny. Pokud máte další otázky, pokračujete v placené konzultaci: ${PLACENA_POPIS}. Teď ve zkušebním provozu ji máte zdarma na ${PLATNOST_TEXT}, později bude placená${CENA ? ` (${CENA})` : ""}. Objednání do ordinace je vždy zdarma – stačí napsat „objednat“. Při akutních potížích volejte 155.`;
/* právě padla poslední bezplatná odpověď a běží zkušební provoz → odemknout placenou konzultaci a říct to pacientovi */
function hnedZkusebni(id) {
  const c = chats.get(id);
  return ZKUSEBNI && !jeZaplaceno(id) && c && !c.objednavani && c.q === ZDARMA;
}
/* web hovor: odemknutí zkušební placené konzultace (bez platby), nejvýš ZKUSEBNI_IP_DEN× za den z jedné adresy */
const ZKUSEBNI_IP_DEN = Number(process.env.ZKUSEBNI_IP_DEN || 3);
const zkusebniIp = new Map(); // ip → { n, t }
function zkusebniPovolit(ip) {
  const now = Date.now(), w = zkusebniIp.get(ip);
  if (!w || now - w.t > 24 * 3600e3) { zkusebniIp.set(ip, { n: 1, t: now }); return true; }
  if (w.n >= ZKUSEBNI_IP_DEN) return false;
  w.n++; return true;
}
/* web hovor zdarma: otázky se počítají i na serveru podle adresy – smazáním dat prohlížeče nebo anonymním oknem se limit neobejde */
const HLAS_AGENT_ZDARMA = process.env.HLAS_AGENT_ZDARMA || "agent_2501m42za8c0f1m83g0r92ajwavv"; // „Doctor – AI poradna MUDr. Ditla“
const HOVOR_ZDARMA_IP_DEN = Number(process.env.HOVOR_ZDARMA_IP_DEN || 3 * HOVOR_ZDARMA);
const hovorIp = new Map(); // ip → { d: "YYYY-MM-DD", n }
const dnesUtc = () => new Date().toISOString().slice(0, 10);
const hovorPocet = (ip) => { const w = hovorIp.get(ip); return w && w.d === dnesUtc() ? w.n : 0; };
const hovorZbyva = (ip) => HOVOR_ZDARMA_IP_DEN > 0 ? Math.max(0, HOVOR_ZDARMA_IP_DEN - hovorPocet(ip)) : null;
function hovorPricti(ip) {
  const d = dnesUtc(), w = hovorIp.get(ip);
  if (!w || w.d !== d) hovorIp.set(ip, { d, n: 1 }); else w.n++;
  if (hovorIp.size > 5000) for (const [k, v] of hovorIp) if (v.d !== d) hovorIp.delete(k);
}
const zdarmaVeta = () => ({ 1: "První odpověď poradny je zdarma", 2: "Dvě odpovědi poradny jsou zdarma", 3: "Tři odpovědi poradny jsou zdarma", 4: "Čtyři odpovědi poradny jsou zdarma" })[ZDARMA] || `Prvních ${ZDARMA} odpovědí poradny je zdarma`;
function paywallText(psid) {
  if (!PAYWALL) return `${zdarmaVeta()} a ta bezplatná část teď skončila. Připravujeme placenou konzultaci: ${PLACENA_POPIS}.\n` +
    "Objednat do ordinace se můžete zdarma – stačí napsat „objednat“. Nový dotaz můžete poslat zítra. Při akutních potížích volejte 155.";
  return `${zdarmaVeta()}. Pokračovat můžete v placené konzultaci${CENA ? ` za ${CENA}` : ""} (platí ${PLATNOST_TEXT}): ${PLACENA_POPIS}. Zaplatíte tady: ${platebniOdkaz(psid)}\n` +
    "Po zaplacení mi sem napište, na čem jsme skončili, a pokračujeme. Objednání do ordinace je zdarma – stačí napsat „objednat“. Při akutních potížích volejte 155.";
}
/* po restartu obnoví zaplacené z posledních plateb ve Stripe (paměť se na Renderu při uspání maže) */
async function stripeObnov() {
  if (!STRIPE_SECRET_KEY) return;
  const od = Math.floor(Date.now() / 1000) - PLATBA_PLATNOST_H * 3600;
  const r = await fetch(`https://api.stripe.com/v1/checkout/sessions?limit=100&status=complete&created[gte]=${od}`, { headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` } });
  if (!r.ok) throw new Error(`stripe ${r.status}: ${(await r.text()).slice(0, 150)}`);
  for (const s of (await r.json()).data || []) {
    const zbyva = (s.created * 1000 + PLATBA_PLATNOST_H * 3600e3 - Date.now()) / 3600e3;
    if (s.client_reference_id && s.payment_status === "paid" && zbyva > 0) odemknout(s.client_reference_id, zbyva);
  }
}
if (PAYWALL && STRIPE_SECRET_KEY) setTimeout(() => stripeObnov().catch(e => log(`stripe obnova: ${e.message}`)), 4000);
function stripePodpisOk(raw, hlavicka) {
  if (!STRIPE_WEBHOOK_SECRET || !hlavicka) return false;
  const p = {}; for (const kv of String(hlavicka).split(",")) { const i = kv.indexOf("="); const k = kv.slice(0, i), v = kv.slice(i + 1); if (k === "t" || (k === "v1" && !p.v1)) p[k] = v; }
  if (!p.t || !p.v1 || Math.abs(Date.now() / 1000 - Number(p.t)) > 600) return false;
  const h = require("crypto").createHmac("sha256", STRIPE_WEBHOOK_SECRET).update(`${p.t}.${raw}`).digest("hex");
  return h.length === p.v1.length && require("crypto").timingSafeEqual(Buffer.from(h), Buffer.from(p.v1));
}
/* právě padla poslední bezplatná odpověď a dá se platit → odkaz se pošle hned za ni */
function hnedPlatba(id) {
  const c = chats.get(id);
  return PAYWALL && LIMIT && !jeZaplaceno(id) && c && !c.objednavani && c.q === ZDARMA;
}
/* vrací true, když zprávu vyřídil paywall (model se nevolá) */
async function paywallKontrola(psid, text) {
  if (!LIMIT || jeZaplaceno(psid)) return false;
  if (CERVENE.test(text)) { await fbSend(psid, "To zní vážně – volejte prosím hned 155 nebo jeďte na pohotovost. Na odpověď z chatu nečekejte."); log(`červený praporek → FB ${psid}`); return true; }
  const c = chats.get(psid);
  const q = c && Date.now() - c.t < CHAT_TTL ? (c.q || 0) : 0;
  if (q < ZDARMA || OBJEDNAT.test(text) || (c && c.objednavani)) return false;
  /* zkušební provoz (např. po vypršení odemknutí): odemknout znovu, oznámit a odpovědět */
  if (ZKUSEBNI) { odemknout(psid); await fbSend(psid, zkusebniText()); log(`zkušební placená → FB ${psid}`); return false; }
  await fbSend(psid, paywallText(psid)); log(`paywall → FB ${psid}`);
  return true;
}

/* Odpověď pacientovi + objednávka Pavlovi (přes Fabla na AInetu) */
const HARD_CAP = Number(process.env.MAX_ZPRAV || 10);
async function poradna(psid, text) {
  const c0 = chats.get(psid);
  if (c0 && (c0.n || 0) >= (jeZaplaceno(psid) ? HARD_CAP * 3 : HARD_CAP) && Date.now() - c0.t < CHAT_TTL) {
    const msg = "Tady bych to pro dnešek uzavřel – víc už zvládne jen vyšetření. Napište „objednat“ a domluvíme termín, nebo se ozvěte zítra s novým dotazem. Při akutních potížích volejte 155.";
    await fbSend(psid, msg); log(`limit zpráv → FB ${psid}`); return;
  }
  if (await paywallKontrola(psid, text)) return;
  await fbTyping(psid);
  const full = await askModel(psid, text);
  const hit = OBJ.exec(full);
  const reply = full.replace(OBJ, "").trim() || "Rozumím. Můžete mi to prosím napsat ještě jednou?";
  await fbSend(psid, reply);
  log(`poradna → FB ${psid}: ${reply.slice(0, 60)}`);
  await sendVoiceIfShort(psid, reply);
  if (!hit && hnedPlatba(psid)) { try { await fbSend(psid, paywallText(psid)); log(`platební odkaz po poslední bezplatné → FB ${psid}`); } catch (e) { log(`platební odkaz: ${e.message}`); } }
  if (!hit && hnedZkusebni(psid)) { odemknout(psid); try { await fbSend(psid, zkusebniText()); log(`zkušební placená po poslední bezplatné → FB ${psid}`); } catch (e) { log(`zkušební placená: ${e.message}`); } }
  if (hit) {
    const souhrn = `OBJEDNÁNÍ z Messengeru (psid ${psid}, ${new Date().toISOString().slice(0, 16)})\n${hit[1].trim()}`;
    log(`objednávka: ${hit[1].trim().split("\n").slice(0, 2).join(" | ")}`);
    try { await ainetSend(`[OBJEDNANI] ${souhrn}`, OBJEDNAVKY_AGENT); } catch (e) { log(`objednávka → AInet: ${e.message}`); }
  }
}


/* ---------- Chat na webu (stejná poradna jako Messenger) ---------- */
const WEB_ORIGINS = (process.env.WEB_ORIGINS || "https://ditl.aiduo.cz,https://pabloainet.github.io").split(",").map(s => s.trim()).filter(Boolean);
const webLimit = new Map(); // ip → { n, t }
function webPrilisRychle(ip) {
  const now = Date.now(), w = webLimit.get(ip);
  if (!w || now - w.t > 10 * 60e3) { webLimit.set(ip, { n: 1, t: now }); return false; }
  w.n++; return w.n > 30;
}
async function poradnaWeb(id, text) {
  const key = "web_" + id;
  if (/^\s*smazat\s*$/i.test(text)) { chats.delete(key); return { odpoved: "Vaše konverzace byla z paměti poradny smazána." }; }
  const c0 = chats.get(key);
  if (c0 && (c0.n || 0) >= (jeZaplaceno(key) ? HARD_CAP * 3 : HARD_CAP) && Date.now() - c0.t < CHAT_TTL)
    return { odpoved: "Tady bych to pro dnešek uzavřel – víc už zvládne jen vyšetření. Napište „objednat“ a domluvíme termín, nebo se ozvěte zítra s novým dotazem. Při akutních potížích volejte 155." };
  let uvod = "";
  if (LIMIT && !jeZaplaceno(key)) {
    if (CERVENE.test(text)) return { odpoved: "To zní vážně – volejte prosím hned 155 nebo jeďte na pohotovost. Na odpověď z chatu nečekejte." };
    const q = c0 && Date.now() - c0.t < CHAT_TTL ? (c0.q || 0) : 0;
    if (q >= ZDARMA && !OBJEDNAT.test(text) && !(c0 && c0.objednavani)) {
      /* zkušební provoz (např. po vypršení odemknutí): odemknout znovu, oznámit a odpovědět */
      if (ZKUSEBNI) { odemknout(key); uvod = zkusebniText() + "\n\n"; }
      else return { odpoved: paywallText(key), platba: PAYWALL ? platebniOdkaz(key) : null };
    }
  }
  const full = await askModel(key, text);
  const hit = OBJ.exec(full);
  const odpoved = full.replace(OBJ, "").trim() || "Rozumím. Můžete mi to prosím napsat ještě jednou?";
  log(`web ${key} ← ${text.slice(0, 40)} → ${odpoved.slice(0, 50)}`);
  if (hit) {
    const souhrn = `OBJEDNÁNÍ z webu (${key}, ${new Date().toISOString().slice(0, 16)})\n${hit[1].trim()}`;
    try { await ainetSend(`[OBJEDNANI] ${souhrn}`, OBJEDNAVKY_AGENT); } catch (e) { log(`objednávka z webu → AInet: ${e.message}`); }
  }
  if (!hit && hnedPlatba(key)) return { odpoved: odpoved + "\n\n" + paywallText(key), platba: platebniOdkaz(key) };
  if (!hit && hnedZkusebni(key)) { odemknout(key); log(`zkušební placená → web ${key}`); return { odpoved: uvod + odpoved + "\n\n" + zkusebniText(), zkusebni: true }; }
  return { odpoved: uvod + odpoved };
}

/* ---------- Poslední „Studie týdne“ z FB stránky (zrcadlení na web) ---------- */
const POSLEDNI_TAG = process.env.POSLEDNI_TAG || "#StudieTýdne";
let posledniCache = { t: 0, data: null };
async function posledniPrispevek() {
  if (Date.now() - posledniCache.t < 30 * 60e3) return posledniCache.data;
  const r = await fetch(`https://graph.facebook.com/v21.0/me/posts?fields=message,full_picture,permalink_url,created_time&limit=25&access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || `Graph ${r.status}`);
  const p = (j.data || []).find(x => (x.message || "").includes(POSLEDNI_TAG));
  const data = p ? { text: p.message, obrazek: p.full_picture || null, odkaz: p.permalink_url || null, datum: p.created_time || null } : null;
  posledniCache = { t: Date.now(), data };
  return data;
}

/* ---------- Okna (témata): ice breakers + menu v Messengeru + m.me?ref= ---------- */
const TEMATA = {
  poradna:  { title: "🩺 Poradna – mám zdravotní dotaz", opener: "Dobrý den, jsem AI asistent, kterého trénoval MUDr. Pavel Ditl. Napište mi, co vás trápí – zeptám se na pár věcí a poradím, co dál. Při akutních potížích volejte 155." },
  ordinace: { title: "📅 Ordinace – chci se objednat", opener: "Dobrý den, jsem AI asistent MUDr. Ditla. Objednám vás na křečové žíly, hemoroidy, pilonidální sinus nebo laparoskopickou operaci. S čím přicházíte?" },
  operace:  { title: "🔪 Operace – co mě čeká", opener: "Dobrý den, jsem AI asistent MUDr. Ditla. Rád vysvětlím, jak operace probíhá, jak se připravit a jak dlouho trvá návrat do práce – včetně laserové metody. Které operace se to týká?" },
  faq:      { title: "❓ Časté dotazy", opener: "Dobrý den, jsem AI asistent MUDr. Ditla. Nejčastěji se lidé ptají: Kdy k lékaři s hemoroidy? Bolí sono žil? Jak dlouho se hojí laser? Co si vzít do ordinace? Napište svou otázku, nebo některou z těchto." },
  metlicky: { title: "✨ Metličky – laser / sklerotizace", opener: "Dobrý den, jsem AI asistent MUDr. Ditla. Metličkové žilky ošetřujeme laserem zvenku nebo pěnovou sklerotizací, bez řezu. Kde je máte a jak dlouho – a vadí jen vzhled, nebo i pálí?" },
  medikace: { title: "💊 Medikace (připravujeme)", opener: "🚧 Medikaci připravujeme. Zatím není k dispozici – ozveme se na této stránce, až ji spustíme. S ostatním vám rád pomůžu: napište, co vás trápí." },
};
const TOPIC_RE = /^TOPIC_([A-Z]+)$/;

async function startTopic(psid, key) {
  const t = TEMATA[key]; if (!t) return false;
  const now = Date.now();
  const c = { turns: [{ role: "user", content: `Pacient zvolil téma: ${t.title.replace(/^\S+\s/, "")}.` }, { role: "assistant", content: t.opener }], t: now, n: 1, q: 0, tema: key, objednavani: key === "ordinace" };
  chats.set(psid, c);
  await fbSend(psid, t.opener);
  await sendVoiceIfShort(psid, t.opener);
  log(`téma ${key} → FB ${psid}`);
  return true;
}

/* Nastavení Messenger profilu (ice breakers + menu): GET /setup-messenger?key=VERIFY_TOKEN */
async function fbSendQuickReplies(psid, text, items) {
  const r = await fetch(`https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: psid }, messaging_type: "RESPONSE", message: { text, quick_replies: items.map(([title, payload]) => ({ content_type: "text", title: title.slice(0, 20), payload })) } }),
  });
  if (!r.ok) throw new Error(`FB quick replies ${r.status}: ${(await r.text()).slice(0, 200)}`);
}
/* nabídka témat jako rychlé odpovědi (po kliknutí na „Další témata“ v menu) */
async function sendTopicMenu(psid) {
  await fbSendQuickReplies(psid, "S čím vám můžu pomoct?", [
    ["🩺 Poradna", "TOPIC_PORADNA"], ["📅 Ordinace", "TOPIC_ORDINACE"], ["🔪 Operace", "TOPIC_OPERACE"], ["✨ Metličky", "TOPIC_METLICKY"], ["❓ Časté dotazy", "TOPIC_FAQ"], ["💊 Medikace 🚧", "TOPIC_MEDIKACE"],
  ]);
  log(`menu témat → FB ${psid}`);
}

async function setupMessengerProfile() {
  const parts = {
    get_started: { get_started: { payload: "TOPIC_MENU" } },
    greeting: { greeting: [{ locale: "default", text: "Dobrý den! Jsem AI asistent, kterého trénoval MUDr. Pavel Ditl. Vyberte, s čím přicházíte, nebo rovnou napište." }] },
    ice_breakers: { ice_breakers: [{ locale: "default", call_to_actions: [
      { question: TEMATA.poradna.title,  payload: "TOPIC_PORADNA" },
      { question: TEMATA.ordinace.title, payload: "TOPIC_ORDINACE" },
      { question: TEMATA.operace.title,  payload: "TOPIC_OPERACE" },
      { question: TEMATA.faq.title,      payload: "TOPIC_FAQ" },
    ] }] },
    persistent_menu: { persistent_menu: [{ locale: "default", composer_input_disabled: false, call_to_actions: [
      { type: "postback", title: "🩺 Poradna",     payload: "TOPIC_PORADNA" },
      { type: "postback", title: "📅 Ordinace",    payload: "TOPIC_ORDINACE" },
      { type: "postback", title: "☰ Další témata", payload: "TOPIC_MENU" },
    ] }] },
  };
  const out = {};
  for (const [k, body] of Object.entries(parts)) {
    const r = await fetch(`https://graph.facebook.com/v21.0/me/messenger_profile?access_token=${encodeURIComponent(PAGE_ACCESS_TOKEN)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    out[k] = `${r.status} ${(await r.text()).slice(0, 100)}`;
  }
  return { status: 200, body: JSON.stringify(out) };
}

/* ---------- Doručování odpovědí z AInetu ---------- */
const seen = new Set();               // id zpráv, které už šly do Messengeru
let primed = false;                   // první průchod jen načte historii, nic neposílá

async function pump() {
  try {
    const msgs = await ainetInbox();
    for (const m of msgs) {
      const id = m.id || `${m.kdy || m.t}|${m.text}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!primed) continue;
      const from = m.od || m.fromName || m.from || "";
      if (!ODPOVIDAJICI.has(from)) continue;
      const hit = TAG.exec(m.text || "");
      if (!hit) continue;
      const psid = hit[1];
      const reply = (m.text || "").replace(TAG, "").trim();
      if (!reply) continue;
      const odOrganizera = from === ORGANIZER_NAME;
      try { await fbSend(psid, reply, odOrganizera ? "CONFIRMED_EVENT_UPDATE" : undefined); }
      catch (e) {
        log(`${from} → FB ${psid}: NEDORUČENO (${e.message.slice(0, 120)})`);
        if (odOrganizera) { try { await ainetSend(`[HOVOR] Zpráva pacientovi (Messenger ${psid}) se NEDORUČILA: ${e.message.slice(0, 200)} — zavolej nebo pošli SMS. Text: ${reply.slice(0, 200)}`, ORGANIZER_NAME); } catch {} }
        continue;
      }
      log(`${from} → FB ${psid}: ${reply.slice(0, 60)}`);
      if (!odOrganizera) await sendVoiceIfShort(psid, reply);
    }
    primed = true;
    if (seen.size > 5000) seen.clear();
  } catch (e) { log(`pump: ${e.message}`); }
}
setInterval(pump, 5000);
pump();
if (process.env.SETUP_MESSENGER_ON_BOOT !== "0" && PAGE_ACCESS_TOKEN) {
  setTimeout(async () => { try { const r = await setupMessengerProfile(); log(`messenger profil: ${r.body.slice(0, 300)}`); } catch (e) { log(`messenger profil: ${e.message}`); } }, 3000);
}

const SOUKROMI_HTML = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ochrana soukromí – Pavel Ditl MD</title>
<style>body{font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.55;color:#111}h1{font-size:26px}h2{font-size:18px;margin-top:28px}</style></head><body>
<h1>Ochrana soukromí – AI poradna stránky Pavel Ditl MD</h1>
<p>Platí od 17. 9. 2026. Správce: MUDr. Pavel Ditl, provozovatel facebookové stránky <strong>Pavel Ditl MD</strong> a aplikace <strong>AInet Most</strong>.</p>
<h2>Co aplikace dělá</h2>
<p>Aplikace AInet Most přijímá zprávy, které pošlete stránce Pavel Ditl MD přes Messenger, a odpovídá na ně pomocí umělé inteligence. Odpovědi jsou informační a nenahrazují lékařské vyšetření. AI se v konverzaci vždy představí jako AI. Hlasové zprávy namlouvá umělá inteligence hlasem MUDr. Ditla.</p>
<h2>Jaké údaje zpracováváme</h2>
<ul><li>obsah zpráv, které stránce pošlete, a identifikátor vaší konverzace v Messengeru (PSID);</li>
<li>u chatu na webu obsah zpráv a náhodný identifikátor konverzace uložený ve vašem prohlížeči;</li>
<li>u hovoru s AI (na webu nebo po telefonu) přepis a zvuk hovoru – zpracovává je ElevenLabs a slouží jen k odpovědi a objednání;</li>
<li>pokud se chcete objednat do ordinace: jméno, telefonní číslo, věk, popis potíží a preferovaný den vyšetření.</li></ul>
<p>Nepožadujeme rodné číslo, číslo pojištěnce, adresu ani fotografie. Prosíme, neposílejte je.</p>
<h2>Účel a právní základ</h2>
<p>Zodpovězení vašeho dotazu a objednání do ordinace (plnění smlouvy / oprávněný zájem, čl. 6 odst. 1 písm. b) a f) GDPR). Údaje o zdravotním stavu zpracováváme na základě vašeho výslovného souhlasu, který dáváte odesláním zprávy (čl. 9 odst. 2 písm. a) GDPR); souhlas můžete kdykoli odvolat.</p>
<h2>Kdo údaje zpracovává</h2>
<ul><li>Meta Platforms (Messenger) – doručení zpráv;</li>
<li>Render (hosting aplikace, EU/USA);</li>
<li>Stripe (platby za placenou konzultaci) – zpracovává platební údaje, my vidíme jen potvrzení platby;</li>
<li>Anthropic (jazykový model generující odpovědi) a ElevenLabs (převod textu na hlas) – zpracovávají text konverzace pouze pro vytvoření odpovědi.</li></ul>
<h2>Doba uložení</h2>
<p>Obsah konverzace držíme v paměti aplikace nejvýše 24 hodin; během této doby ho může MUDr. Ditl zkontrolovat a opravit případné chyby AI. Shrnutí objednávky (jméno, telefon, potíže, termín) předáváme ordinaci a mažeme po vyšetření, nejpozději do 90 dnů. Historii v Messengeru spravuje Meta podle svých pravidel.</p>
<h2>Vaše práva</h2>
<p>Máte právo na přístup k údajům, jejich opravu, výmaz, omezení zpracování, přenositelnost a právo vznést námitku. Napište na stránku Pavel Ditl MD do zpráv slovo <strong>SMAZAT</strong>, nebo kontaktujte správce e-mailem uvedeným na stránce; údaje odstraníme do 30 dnů. Stížnost lze podat u Úřadu pro ochranu osobních údajů (uoou.gov.cz).</p>
<h2>Smazání dat</h2>
<p>Pokyn ke smazání všech údajů spojených s vaší konverzací: pošlete stránce zprávu <strong>SMAZAT</strong>, nebo použijte odkaz <a href="/soukromi/smazani">/soukromi/smazani</a>.</p>
</body></html>`;

const MME = "https://m.me/1329907923537973";
const ROZCESTNIK_HTML = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pavel Ditl MD – AI poradna</title>
<style>body{margin:0;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:#0e2a47;color:#f5f7fa}main{max-width:720px;margin:0 auto;padding:32px 20px}h1{font-size:26px;margin:0 0 6px}p.l{color:#aabed2;margin:0 0 24px}
.g{display:grid;grid-template-columns:1fr 1fr;gap:14px}a.t{display:block;background:#163a60;border-left:8px solid #58c4b4;border-radius:14px;padding:18px;color:#f5f7fa;text-decoration:none}a.t b{display:block;font-size:20px;margin-bottom:6px}a.t span{color:#aabed2;font-size:14px}a.t.uc{opacity:.6;border-left-color:#aabed2}
small{display:block;color:#aabed2;margin-top:24px}@media(max-width:520px){.g{grid-template-columns:1fr}}</style></head><body><main>
<h1>Pavel Ditl MD · AI poradna</h1><p class="l">Vyberte, s čím přicházíte. Otevře se Messenger a odpoví AI, kterou trénoval MUDr. Ditl.</p>
<div class="g">
<a class="t" href="${MME}?ref=poradna"><b>🩺 Poradna</b><span>Mám zdravotní dotaz – žíly, hemoroidy, kýla, hojení…</span></a>
<a class="t" href="${MME}?ref=ordinace"><b>📅 Ordinace</b><span>Chci se objednat: pondělí Bulovka, čtvrtek Neratovice</span></a>
<a class="t" href="${MME}?ref=operace"><b>🔪 Operace</b><span>Co mě čeká, příprava, laser, návrat do práce</span></a>
<a class="t" href="${MME}?ref=metlicky"><b>✨ Metličky</b><span>Metličkové žilky – laser zvenku nebo pěnová sklerotizace</span></a>
<a class="t" href="${MME}?ref=faq"><b>❓ Časté dotazy</b><span>Kdy k lékaři, bolí sono, co si vzít s sebou</span></a>
<a class="t uc" href="${MME}?ref=medikace"><b>💊 Medikace</b><span>🚧 Připravujeme</span></a>
</div>
<small>Jsem AI – odpovědi jsou informační a nenahrazují vyšetření. Při akutních potížích volejte 155. · <a href="/soukromi" style="color:#58c4b4">Ochrana soukromí</a></small>
</main></body></html>`;

function readRaw(req) {
  return new Promise((res) => { let d = ""; req.on("data", c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on("end", () => res(d)); });
}

/* ---------- HTTP: webhook od Mety ---------- */
function readBody(req) {
  return new Promise((res, rej) => {
    let d = ""; req.on("data", c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on("end", () => { try { res(d ? JSON.parse(d) : {}); } catch (e) { rej(e); } });
  });
}

/* Studie týdne: obrázky z Drivu v paměti (max 50, nejstarší ven) */
const studieCache = new Map();

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (url.pathname === "/stav" && req.method === "GET") {
      if (url.searchParams.get("key") !== VERIFY_TOKEN) { res.writeHead(403); return res.end("forbidden"); }
      const el = await elevenStav().catch(e => ({ error: e.message }));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ rezim: PORADNA && INSTRUKCE ? "poradna" : "fable", hlasovky: VOICE_ON, model: MODEL, konverzaci_v_pameti: chats.size, paywall: PAYWALL, zkusebni: ZKUSEBNI, limit_zdarma: LIMIT, hovor_zdarma: HOVOR_ZDARMA, placeny_hlas: !!HLAS_PLACENY_AGENT, literatura_poradna: LIT_PORADNA, zdarma_smycek: ZDARMA, zaplacenych: [...zaplaceno.values()].filter(t => t > Date.now()).length, elevenlabs: el }));
    }
    if (url.pathname === "/setup-messenger" && req.method === "GET") {
      if (url.searchParams.get("key") !== VERIFY_TOKEN) { res.writeHead(403); return res.end("forbidden"); }
      const out = await setupMessengerProfile();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); return res.end(JSON.stringify(out));
    }
    if (url.pathname === "/" || url.pathname === "/rozcestnik") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(ROZCESTNIK_HTML); }
    if (url.pathname === "/soukromi" || url.pathname === "/privacy") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(SOUKROMI_HTML); }
    if (url.pathname === "/soukromi/smazani") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end("<!doctype html><meta charset=utf-8><p>Pro smazání svých údajů pošlete stránce Pavel Ditl MD do Messengeru zprávu <b>SMAZAT</b>. Údaje odstraníme do 30 dnů.</p>"); }

    /* ověření webhooku (Meta ho zavolá jednou při nastavení) */
    if (url.pathname === "/webhook" && req.method === "GET") {
      const ok = url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === VERIFY_TOKEN;
      res.writeHead(ok ? 200 : 403);
      return res.end(ok ? url.searchParams.get("hub.challenge") : "forbidden");
    }

    /* příchozí zprávy z Messengeru */
    if (url.pathname === "/webhook" && req.method === "POST") {
      const body = await readBody(req);
      res.writeHead(200); res.end("EVENT_RECEIVED");   // Meta chce 200 hned
      if (body.object !== "page") return;
      for (const entry of body.entry || []) {
        for (const ev of entry.messaging || []) {
          const psid = ev.sender?.id;
          if (!psid) continue;
          /* kliknutí na okno (ice breaker / menu / Get started) nebo m.me?ref=tema */
          const payload = ev.postback?.payload || ev.message?.quick_reply?.payload || "";
          if (payload === "TOPIC_MENU") { try { await sendTopicMenu(psid); } catch (e) { log(`menu: ${e.message}`); } continue; }
          const ref = (ev.referral?.ref || ev.postback?.referral?.ref || "").toLowerCase();
          const hit = TOPIC_RE.exec(payload);
          const key = hit ? hit[1].toLowerCase() : (ref && TEMATA[ref] ? ref : null);
          if (key) {
            try { await startTopic(psid, key); } catch (e) { log(`téma: ${e.message}`); }
            continue;
          }
          const text = ev.message?.text;
          if (!text || ev.message?.is_echo) continue;
          /* Pavel: „přihlásit“ → jednorázový odkaz do soukromé sekce */
          const prikaz = pavel.messengerPrikaz(psid, text);
          if (prikaz) { await fbSend(psid, prikaz); log(`přihlašovací odkaz → FB ${psid}`); continue; }
          if (/^\s*smazat\s*$/i.test(text)) {
            chats.delete(psid);
            await fbSend(psid, "Vaše konverzace byla z paměti poradny smazána. Historii v Messengeru můžete odstranit sami v aplikaci.");
            continue;
          }
          if (PORADNA && INSTRUKCE) {
            log(`FB ${psid} → poradna: ${text.slice(0, 60)}`);
            try { await poradna(psid, text); }
            catch (e) { log(`poradna: ${e.message}`); await fbSend(psid, "Omlouvám se, teď nemůžu odpovědět. Zkuste to prosím za chvíli; při akutních potížích volejte 155."); }
            continue;
          }
          log(`FB ${psid} → Fable: ${text.slice(0, 60)}`);
          try { await ainetSend(`[FB:${psid}] ${text}`); }
          catch (e) { log(`ainetSend: ${e.message}`); await fbSend(psid, "Fable je teď mimo síť, zkus to za chvíli."); }
        }
      }
      return;
    }

    /* platba: Stripe webhook (checkout.session.completed) → odemkne konverzaci */
    if (url.pathname === "/platba/stripe" && req.method === "POST") {
      const raw = await readRaw(req);
      if (!stripePodpisOk(raw, req.headers["stripe-signature"])) { res.writeHead(400); return res.end("bad signature"); }
      res.writeHead(200); res.end("ok");
      const s = JSON.parse(raw).data?.object || {};
      if (s.object === "checkout.session" && s.client_reference_id && s.payment_status === "paid") {
        odemknout(s.client_reference_id);
        if (/^\d+$/.test(s.client_reference_id)) { try { await fbSend(s.client_reference_id, `Děkuji, platba prošla. Teď jste v placené konzultaci (platí ${PLATNOST_TEXT}): ${PLACENA_POPIS}. Napište, na čem jsme skončili, a pokračujeme.`); } catch (e) { log(`po platbě: ${e.message}`); } }
      }
      return;
    }
    /* ruční odemknutí (např. platba převodem): GET /platba/odemknout?key=VERIFY_TOKEN&id=PSID&hodin=24 */
    if (url.pathname === "/platba/odemknout" && req.method === "GET") {
      if (url.searchParams.get("key") !== VERIFY_TOKEN) { res.writeHead(403); return res.end("forbidden"); }
      const id = url.searchParams.get("id"); if (!id) { res.writeHead(400); return res.end("chybí id"); }
      odemknout(id, Number(url.searchParams.get("hodin") || PLATBA_PLATNOST_H));
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ ok: true, id }));
    }

    /* soukromá sekce MUDr. Ditla: literatura, příspěvky, novinky (později operační program) */
    if (url.pathname === "/pavel" || url.pathname.startsWith("/pavel/")) { await pavel.handle(req, res, url); return; }

    /* chat na webu: POST /web/chat { id, text } → { odpoved } */
    if (url.pathname === "/web/chat") {
      const origin = req.headers.origin || "";
      const cors = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
      if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
      const json = (st, o) => { res.writeHead(st, { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
      if (req.method !== "POST") return json(405, { chyba: "jen POST" });
      if (!PORADNA || !INSTRUKCE) return json(503, { odpoved: "Poradna je teď mimo provoz. Napište nám prosím do Messengeru; při akutních potížích volejte 155." });
      const ip = klientIp(req);
      if (webPrilisRychle(ip)) return json(429, { odpoved: "Píšete moc rychle za sebou, chvilku počkejte. Při akutních potížích volejte 155." });
      let body; try { body = await readBody(req); } catch { return json(400, { chyba: "špatný JSON" }); }
      const id = String(body.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      const text = String(body.text || "").slice(0, 1500).trim();
      if (id.length < 8 || !text) return json(400, { chyba: "chybí id nebo text" });
      try { return json(200, await poradnaWeb(id, text)); }
      catch (e) { log(`web chat: ${e.message}`); return json(500, { odpoved: "Omlouvám se, teď nemůžu odpovědět. Zkuste to prosím za chvíli; při akutních potížích volejte 155." }); }
    }

    /* web: GET /web/posledni → { prispevek } (poslední příspěvek s #StudieTýdne, cache 30 min) */
    if (url.pathname === "/web/posledni" && (req.method === "GET" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=600" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      let out, st = 200;
      try { out = { prispevek: await posledniPrispevek() }; }
      catch (e) { log(`posledni: ${e.message}`); st = 502; out = { prispevek: null, chyba: e.message.slice(0, 200) }; }
      res.writeHead(st, st === 200 ? h : { ...h, "Cache-Control": "no-store" }); return res.end(JSON.stringify(out));
    }

    /* web: GET /web/limity → veřejné nastavení bezplatné části a placení (pro chat a hovor na webu) */
    if (url.pathname === "/web/limity" && (req.method === "GET" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      res.writeHead(200, h);
      return res.end(JSON.stringify({ zdarma: ZDARMA, hovor_zdarma: HOVOR_ZDARMA, limit: LIMIT, platba: PAYWALL, zkusebni: ZKUSEBNI, platnost: PLATNOST_TEXT, cena: CENA || null, platba_url: PAYWALL ? PLATBA_URL : null, placeny_hlas: !!(HLAS_PLACENY_AGENT && ELEVENLABS_API_KEY) }));
    }

    /* zkušební provoz: POST /web/zkusebni { id } → odemkne placenou konzultaci (chat i hovor) pro web_<id> bez platby */
    if (url.pathname === "/web/zkusebni" && (req.method === "POST" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      const json = (st, o) => { res.writeHead(st, h); res.end(JSON.stringify(o)); };
      if (!ZKUSEBNI) return json(409, { ok: false, chyba: "zkušební provoz není zapnutý" });
      let b; try { b = await readBody(req); } catch { return json(400, { ok: false, chyba: "špatný JSON" }); }
      const id = String((b && b.id) || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
      if (id.length < 8) return json(400, { ok: false, chyba: "chybí id" });
      const key = "web_" + id;
      if (jeZaplaceno(key)) return json(200, { ok: true, platnost: PLATNOST_TEXT });
      if (!zkusebniPovolit(klientIp(req))) return json(429, { ok: false, chyba: "Zkušební konzultaci už jste dnes z tohoto připojení využili. Zkuste to zítra, nebo se objednejte do ordinace." });
      odemknout(key); log(`zkušební placená → web hovor ${key}`);
      return json(200, { ok: true, platnost: PLATNOST_TEXT });
    }

    /* bezplatný hovor: GET /hlas/token-zdarma → { token, zbyva } pro bezplatného agenta; 429 { limit } po HOVOR_ZDARMA_IP_DEN otázkách za den z jedné adresy */
    if (url.pathname === "/hlas/token-zdarma" && (req.method === "GET" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      const json = (st, o) => { res.writeHead(st, h); res.end(JSON.stringify(o)); };
      const ip = klientIp(req), zbyva = hovorZbyva(ip);
      if (zbyva === 0) { log("hovor zdarma: denní limit adresy"); return json(429, { limit: true, zbyva: 0 }); }
      if (webPrilisRychle("hovor_" + ip)) return json(429, { chyba: "příliš mnoho požadavků", zbyva });
      if (!ELEVENLABS_API_KEY || !HLAS_AGENT_ZDARMA) return json(503, { zbyva });
      try {
        const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=${encodeURIComponent(HLAS_AGENT_ZDARMA)}`, { headers: { "xi-api-key": ELEVENLABS_API_KEY } });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.token) throw new Error(`ElevenLabs ${r.status}`);
        return json(200, { token: j.token, zbyva });
      } catch (e) { log(`hlas/token-zdarma: ${e.message}`); return json(502, { zbyva }); } // web pak spojí hovor přímo přes agentId
    }

    /* bezplatný hovor: POST /hlas/otazka → započítá otázku volajícího k jeho adrese (posílá web při každé otázce) */
    if (url.pathname === "/hlas/otazka" && (req.method === "POST" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      const ip = klientIp(req);
      hovorPricti(ip);
      res.writeHead(200, h); return res.end(JSON.stringify({ ok: true, zbyva: hovorZbyva(ip) }));
    }

    /* placený hovor: GET /hlas/token?id=web_… → { token } pro placeného agenta, jen když je id zaplacené */
    if (url.pathname === "/hlas/token" && (req.method === "GET" || req.method === "OPTIONS")) {
      const origin = req.headers.origin || "";
      const h = { "Access-Control-Allow-Origin": WEB_ORIGINS.includes(origin) ? origin : WEB_ORIGINS[0], "Vary": "Origin", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") { res.writeHead(204, h); return res.end(); }
      const json = (st, o) => { res.writeHead(st, h); res.end(JSON.stringify(o)); };
      const id = String(url.searchParams.get("id") || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
      if (!HLAS_PLACENY_AGENT || !ELEVENLABS_API_KEY) return json(503, { zaplaceno: false, chyba: "placený hovor zatím není zapnutý" });
      if (!id || !jeZaplaceno(id)) return json(402, { zaplaceno: false });
      try {
        const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=${encodeURIComponent(HLAS_PLACENY_AGENT)}`, { headers: { "xi-api-key": ELEVENLABS_API_KEY } });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.token) throw new Error(`ElevenLabs ${r.status}`);
        log(`placený hovor: token pro ${id}`);
        return json(200, { zaplaceno: true, token: j.token });
      } catch (e) { log(`hlas/token: ${e.message}`); return json(502, { zaplaceno: true, chyba: "hovor se teď nepodařilo připravit" }); }
    }

    /* nástroj placeného hlasového agenta: POST /hlas/literatura { dotaz } → stručný výtah z PubMedu (Europe PMC) */
    if (url.pathname === "/hlas/literatura" && req.method === "POST") {
      const json = (st, o) => { res.writeHead(st, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
      if (process.env.HLAS_KLIC && req.headers["x-doctor-klic"] !== process.env.HLAS_KLIC) return json(403, { chyba: "forbidden" });
      if (webPrilisRychle("lit_hlas")) return json(429, { vysledek: "Hledání je teď přetížené, odpověz bez literatury." });
      let b; try { b = await readBody(req); } catch { return json(400, { chyba: "špatný JSON" }); }
      const dotaz = String((b && b.dotaz) || "").slice(0, 200).trim();
      if (!dotaz) return json(400, { vysledek: "Chybí dotaz – zadej anglický odborný dotaz, např. 'laser hemorrhoidoplasty recurrence'." });
      try {
        /* nejdřív přehledy a metaanalýzy z posledních ~6 let, pak starší přehledy, nakonec cokoli */
        let v = await lit.hledejClanky(dotaz, { max: 4, typ: "prehledy", odRoku: new Date().getFullYear() - 6, razeni: "relevance" });
        if (!v.clanky.length) v = await lit.hledejClanky(dotaz, { max: 4, typ: "prehledy", razeni: "relevance" });
        if (!v.clanky.length) v = await lit.hledejClanky(dotaz, { max: 4, typ: "vse", razeni: "relevance" });
        const kratce = v.clanky.length ? v.clanky.map((a, i) => `[${i + 1}] ${a.nazev} – ${a.autori}, ${a.casopis} ${a.rok}${a.typy.length ? " (" + a.typy.join(", ") + ")" : ""}. Abstrakt: ${(a.abstrakt || "").slice(0, 900)}`).join("\n\n") : "Nic nenalezeno – zkus obecnější anglický dotaz, nebo odpověz z obecných znalostí a řekni, že konkrétní data nemáš.";
        log(`hlas/literatura: ${dotaz} → ${v.clanky.length}`);
        return json(200, { vysledek: kratce });
      } catch (e) { log(`hlas/literatura: ${e.message}`); return json(502, { vysledek: "Literaturu se teď nepodařilo prohledat, odpověz z obecných znalostí a řekni to." }); }
    }

    /* ---- ORGANIZER: odchozí hovor pacientovi — POST /organizer/zavolat {telefon, jmeno, ucel, termin, misto}
       Volá AInet (ordinace.js) s hlavičkou x-organizer-klic. Hovor vede hlasový agent ElevenLabs
       HLAS_ORGANIZER_AGENT z čísla ELEVENLABS_PHONE_NUMBER_ID (Twilio); proměnné hovoru dostane
       jako dynamic_variables (jmeno, ucel, termin, misto), ať ví, komu a proč volá. */
    if (url.pathname === "/organizer/zavolat" && req.method === "POST") {
      const json = (st, o) => { res.writeHead(st, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
      if (!ORGANIZER_KLIC || req.headers["x-organizer-klic"] !== ORGANIZER_KLIC) return json(403, { ok: false, chyba: "forbidden (ORGANIZER_KLIC)" });
      const agent = process.env.HLAS_ORGANIZER_AGENT, cislo = process.env.ELEVENLABS_PHONE_NUMBER_ID;
      if (!ELEVENLABS_API_KEY || !agent || !cislo) return json(400, { ok: false, chyba: "Na Mostu chybí ELEVENLABS_API_KEY, HLAS_ORGANIZER_AGENT nebo ELEVENLABS_PHONE_NUMBER_ID." });
      let b; try { b = await readBody(req); } catch { return json(400, { ok: false, chyba: "špatný JSON" }); }
      const t = (k) => String((b && b[k]) || "").replace(/[\r\n]+/g, " ").slice(0, 300).trim();
      let tel = t("telefon").replace(/[^\d+]/g, "");
      if (/^\d{9}$/.test(tel)) tel = "+420" + tel;           /* české číslo bez předvolby */
      if (!/^\+\d{9,15}$/.test(tel)) return json(400, { ok: false, chyba: "telefon musí být v mezinárodním tvaru (+420…)" });
      try {
        const r = await fetch("https://api.elevenlabs.io/v1/convai/twilio/outbound-call", {
          method: "POST", headers: { "Content-Type": "application/json", "xi-api-key": ELEVENLABS_API_KEY },
          body: JSON.stringify({ agent_id: agent, agent_phone_number_id: cislo, to_number: tel,
            conversation_initiation_client_data: { dynamic_variables: { jmeno: t("jmeno"), ucel: t("ucel"), termin: t("termin"), misto: t("misto"), ordinace: "MUDr. Pavel Dítl" } } }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { log(`organizer/zavolat: ElevenLabs ${r.status} ${JSON.stringify(d).slice(0, 200)}`); return json(502, { ok: false, chyba: `ElevenLabs ${r.status}: ${(d.detail && (d.detail.message || d.detail)) || "hovor se nepodařilo zahájit"}` }); }
        log(`organizer/zavolat: ${t("ucel")} → ${tel.replace(/\d(?=\d{3})/g, "•")}`);
        return json(200, { ok: true, stav: "zahájen", conversation_id: d.conversation_id || null, call_sid: d.callSid || d.call_sid || null });
      } catch (e) { log(`organizer/zavolat: ${e.message}`); return json(502, { ok: false, chyba: e.message }); }
    }

    /* ---- ORGANIZER: shrnutí hovoru — POST /hlas/po-hovoru (post-call webhook ElevenLabs)
       ElevenLabs po každém hovoru pošle přepis a shrnutí; Most z toho udělá zprávu [HOVOR] Organizerovi,
       aby se objevila v ranním přehledu. Podpis (ELEVENLABS_WEBHOOK_SECRET) se ověří, je-li nastaven. */
    if (url.pathname === "/hlas/po-hovoru" && req.method === "POST") {
      const json = (st, o) => { res.writeHead(st, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(o)); };
      let raw = ""; req.on("data", c => { raw += c; if (raw.length > 2e6) req.destroy(); });
      await new Promise(r => req.on("end", r));
      const tajemstvi = process.env.ELEVENLABS_WEBHOOK_SECRET;
      if (tajemstvi) {
        const sig = String(req.headers["elevenlabs-signature"] || ""); const ts = (sig.match(/t=(\d+)/) || [])[1]; const v0 = (sig.match(/v0=([a-f0-9]+)/) || [])[1];
        const ocek = ts ? require("crypto").createHmac("sha256", tajemstvi).update(`${ts}.${raw}`).digest("hex") : "";
        if (!ts || !v0 || v0 !== ocek) { log("hlas/po-hovoru: špatný podpis"); return json(401, { ok: false }); }
      }
      let b; try { b = JSON.parse(raw); } catch { return json(400, { ok: false }); }
      if (b.type && b.type !== "post_call_transcription") return json(200, { ok: true, ignorovano: b.type });
      const d = b.data || b;
      const an = d.analysis || {};
      const shrnuti = an.transcript_summary || an.summary || "";
      const delka = d.metadata && d.metadata.call_duration_secs ? `${Math.round(d.metadata.call_duration_secs / 60)} min` : "";
      const vysledek = an.call_successful ? `výsledek: ${an.call_successful}` : "";
      const text = `[HOVOR] ${new Date().toISOString().slice(0, 16)}${delka ? " · " + delka : ""}${vysledek ? " · " + vysledek : ""}\n${(shrnuti || "(bez shrnutí)").slice(0, 1500)}`;
      try { await ainetSend(text, ORGANIZER_NAME); log(`hlas/po-hovoru → ${ORGANIZER_NAME}: ${shrnuti.slice(0, 60)}`); return json(200, { ok: true }); }
      catch (e) { log(`hlas/po-hovoru: ${e.message}`); return json(502, { ok: false }); }
    }

    /* hlasový asistent (ElevenLabs, web i telefon): POST /hlas/objednani { jmeno, telefon, den, potiz, … } → objednávka Pavlovi */
    if (url.pathname === "/hlas/objednani" && req.method === "POST") {
      const json = (st, o) => { res.writeHead(st, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
      /* stejná ochrana jako /hlas/literatura: bez správného x-doctor-klic nikdo nezaloží objednávku s cizími údaji */
      if (process.env.HLAS_KLIC && req.headers["x-doctor-klic"] !== process.env.HLAS_KLIC) return json(403, { ok: false, chyba: "forbidden" });
      const ip = klientIp(req);
      if (webPrilisRychle("hlas_" + ip)) return json(429, { ok: false, chyba: "příliš mnoho požadavků" });
      let b; try { b = await readBody(req); } catch { return json(400, { ok: false, chyba: "špatný JSON" }); }
      const t = (k) => String((b && b[k]) || "").replace(/[\r\n]+/g, " ").slice(0, 300).trim();
      if (!t("jmeno") || t("telefon").replace(/\D/g, "").length < 9) return json(400, { ok: false, chyba: "chybí jméno nebo telefonní číslo – zeptej se na ně a zkus to znovu" });
      const souhrn = [`OBJEDNÁNÍ z hlasového hovoru (${new Date().toISOString().slice(0, 16)})`, `Jméno: ${t("jmeno")}`, `Telefon: ${t("telefon")}`,
        `Věk: ${t("vek") || "?"}`, `Diagnóza: ${t("diagnoza") || "?"}`, `Hlavní potíž: ${t("potiz") || "?"}`, `Trvání: ${t("trvani") || "?"}`,
        `Varovné příznaky: ${t("varovne") || "žádné"}`, `Preferovaný den: ${t("den") || "?"}`, `Poznámka: ${t("poznamka") || "-"}`].join("\n");
      try { await ainetSend(`[OBJEDNANI] ${souhrn}`, OBJEDNAVKY_AGENT); }
      catch (e) { log(`objednávka z hovoru → AInet: ${e.message}`); return json(502, { ok: false, chyba: "objednávku se nepodařilo předat – požádej volajícího, ať napíše do chatu na webu nebo zavolá znovu" }); }
      log(`objednávka z hovoru: ${t("jmeno")}, ${t("den")}`);
      return json(200, { ok: true, zprava: "Objednávka je předaná ordinaci. Termín potvrdí do dvou pracovních dnů zprávou nebo SMS." });
    }

    /* ruční/agentní odpověď bez AInetu: GET /reply?key=VERIFY_TOKEN&psid=...&text=... */
    if (url.pathname === "/reply" && req.method === "GET") {
      if (url.searchParams.get("key") !== VERIFY_TOKEN) { res.writeHead(403); return res.end("forbidden"); }
      const psid = url.searchParams.get("psid"); const text = url.searchParams.get("text") || "";
      if (!psid || !text.trim()) { res.writeHead(400); return res.end("psid a text jsou povinné"); }
      await fbSend(psid, text.trim());
      log(`reply → FB ${psid}: ${text.slice(0, 60)}`);
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true }));
      await sendVoiceIfShort(psid, text.trim());
      return;
    }

    /* Studie týdne – veřejný obrázek z Google Drivu pro Metricool
       GET /studie/<DriveFileId>  (nebo /studie/<id>.png); HEAD kvůli kontrolám (curl -I) */
    const studie = /^\/studie\/([^/]+)$/.exec(url.pathname);
    if (studie && (req.method === "GET" || req.method === "HEAD")) {
      const text = (kod, t) => { res.writeHead(kod, { "Content-Type": "text/plain; charset=utf-8" }); return res.end(t); };
      const id = studie[1].replace(/\.(png|jpe?g)$/i, "");
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(id)) return text(400, "Špatné ID");
      try {
        let hit = studieCache.get(id);
        if (!hit) {
          const r = await fetch(`https://drive.usercontent.google.com/download?id=${id}&export=download`, { redirect: "follow" });
          const type = r.headers.get("content-type") || "";
          const disp = r.headers.get("content-disposition") || "";
          if (!r.ok || !type.startsWith("image/") || !/filename\*?=[^;]*studie-tydne-/i.test(disp)) {
            return text(404, "Obrázek není veřejný, neexistuje nebo nemá název studie-tydne-…");
          }
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 8 * 1024 * 1024) { res.writeHead(413); return res.end(); }
          hit = { type, buf };
          studieCache.set(id, hit);
          if (studieCache.size > 50) studieCache.delete(studieCache.keys().next().value);
        }
        res.writeHead(200, { "Content-Type": hit.type, "Content-Length": hit.buf.length, "Cache-Control": "public, max-age=86400" });
        return res.end(req.method === "HEAD" ? undefined : hit.buf);
      } catch (e) {
        log(`studie obrázek: ${e.message}`);
        if (!res.headersSent) return text(502, "Chyba při načtení z Drivu");
        return res.end();
      }
    }

    res.writeHead(404); res.end("not found");
  } catch (e) {
    log(`http: ${e.message}`);
    if (!res.headersSent) { res.writeHead(500); res.end(); }
  }
}).listen(PORT, () => log(`most běží na :${PORT} — webhook /webhook, AInet ${AINET}, cíl ${FABLE}, hlasovky ${VOICE_ON ? "zapnuté" : "vypnuté"}, režim ${PORADNA && INSTRUKCE ? "poradna (model " + MODEL + ")" : "přeposílání Fablovi"}`));
