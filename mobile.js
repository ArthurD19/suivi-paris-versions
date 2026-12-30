/* Suivi Paris sur l'iPhone : l'appli entière tourne dans le navigateur du téléphone, sans serveur.

   Le code Python de l'appli (lecture des bookmakers, base, statistiques) est exécuté par Pyodide (Python compilé en
   WebAssembly). La base SQLite est gardée dans le téléphone (IndexedDB, via le système de fichiers IDBFS de
   Pyodide) et rien ne part sur Internet. Les appels « /api/… » de app.js, faits à un serveur sur l'ordinateur, sont
   ici servis par Application.repondre, le même code que le serveur. Chargé avant app.js. */
(() => {
  const DOSSIER = "/donnees";
  const ecran = document.createElement("div");
  ecran.className = "chargement-mobile";
  ecran.innerHTML = `<div class="chargement-carte">
      <img src="icone.png" alt="" width="72" height="72">
      <b>Suivi Paris</b>
      <div class="barre" role="progressbar" aria-label="Chargement"><i></i></div>
      <span id="chargement-texte">Démarrage</span>
    </div>`;
  // L'avancement, en quatre étapes : la barre avance avec elles.
  const ETAPES = ["Démarrage", "Chargement", "Statistiques", "Tes paris"];
  const texte = (t) => {
    const e = document.getElementById("chargement-texte");
    if (e) e.textContent = t;
    const i = ETAPES.indexOf(t);
    if (i >= 0) ecran.style.setProperty("--avance", `${Math.round(((i + 1) / ETAPES.length) * 100)}%`);
  };
  document.addEventListener("DOMContentLoaded", () => document.body.append(ecran));

  // Pas de zoom au pincement (Safari ignore parfois la consigne de la page) : l'appli garde la taille de l'écran.
  document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });

  // Une nouvelle version publiée : le service worker change, s'installe, et l'appli se recharge une fois dessus
  // (pendant le démarrage seulement, pour ne rien interrompre). Vérifiée à chaque retour dans l'appli.
  if ("serviceWorker" in navigator) {
    const avait = Boolean(navigator.serviceWorker.controller);
    let demarrage = true;
    setTimeout(() => { demarrage = false; }, 20000);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!avait) return;  // première installation : rien à recharger
      if (demarrage) { location.reload(); return; }
      if (window.toast) window.toast("Nouvelle version prête : ferme et rouvre l'appli");
    });
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
    }).catch(() => {});
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  let py = null;
  const pret = (async () => {
    texte("Chargement");
    py = await loadPyodide({ indexURL: new URL("pyodide/", location.href).href });
    texte("Statistiques");
    await py.loadPackage(["numpy", "pandas", "sqlite3", "python-dateutil", "pytz", "six"]);
    texte("Tes paris");
    py.FS.mkdirTree(DOSSIER);
    py.FS.mount(py.FS.filesystems.IDBFS, {}, DOSSIER);
    await new Promise((ok, ko) => py.FS.syncfs(true, (e) => (e ? ko(e) : ok())));
    const zip = await (await fetch("suivi_paris.zip")).arrayBuffer();
    py.unpackArchive(zip, "zip", { extractDir: "/app" });
    py.runPython(`
import os, sys, types
sys.modules.setdefault("segno", types.ModuleType("segno"))  # codes QR de l'accès réseau : sans objet ici
os.environ["SUIVI_PARIS_DONNEES"] = "${DOSSIER}"
sys.path.insert(0, "/app")
from suivi_paris import serveur
APPLI = serveur.Application("${DOSSIER}/paris.db", mobile=True)

def repondre(methode, chemin, requete, brut):
    octets = b"" if brut is None else (brut.to_bytes() if hasattr(brut, "to_bytes") else bytes(brut))
    statut, contenu, type_, entetes = APPLI.repondre(methode, chemin, requete, octets)
    return statut, contenu, type_, entetes or {}
`);
    await sauver();
    ecran.classList.add("fini");
    setTimeout(() => ecran.remove(), 350);
  })().catch((e) => {
    ecran.classList.add("erreur");
    texte(`L'appli n'a pas pu démarrer (${e.message || e}). Ferme-la et rouvre-la.`);
    throw e;
  });

  // Après chaque écriture : la base est recopiée dans le stockage du téléphone.
  let enCours = Promise.resolve();
  const sauver = () => (enCours = enCours.then(() => new Promise((ok) => py.FS.syncfs(false, () => ok()))));

  async function servir(methode, url, corps) {
    await pret;
    const repondre = py.globals.get("repondre");
    const brut = corps == null ? null : typeof corps === "string" ? new TextEncoder().encode(corps) : new Uint8Array(corps);
    const r = repondre(methode, url.pathname.replace(/^.*?(\/api\/)/, "/api/"), url.search.replace(/^\?/, ""), brut);
    const [statut, contenu, type, entetes] = r.toJs({ dict_converter: Object.fromEntries });
    r.destroy();
    repondre.destroy();
    if (methode !== "GET") { await sauver(); synchroBientot(); }
    return new Response(contenu, { status: statut, headers: { "Content-Type": type, ...entetes } });
  }

  /* ------------------------------------------------------------------ synchronisation avec l'ordinateur
     Par le gist secret que l'ordinateur a créé (suivi_paris/synchro.py) : la base de chaque appareil y est compressée
     et chiffrée (AES-256-GCM) ; la clé vient du code de liaison et ne quitte pas les deux appareils. */
  const API = "https://api.github.com";
  const FICHIER_PC = "suivi-paris-pc.bin", FICHIER_IPHONE = "suivi-paris-iphone.bin";
  const lireCfg = () => { try { return JSON.parse(localStorage.getItem("synchro") || "{}"); } catch { return {}; } };
  const garderCfg = (m) => { const c = { ...lireCfg(), ...m }; try { localStorage.setItem("synchro", JSON.stringify(c)); } catch { /* plein */ } return c; };
  let erreurSynchro = null, synchroEnCours = null, minuteurSynchro = null;
  const enBase64 = (o) => { let b = ""; for (let i = 0; i < o.length; i += 0x8000) b += String.fromCharCode(...o.subarray(i, i + 0x8000)); return btoa(b); };
  const deBase64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
  const flux = async (octets, transformation) => new Uint8Array(await new Response(new Blob([octets]).stream().pipeThrough(transformation)).arrayBuffer());
  async function cle(cfg) { return crypto.subtle.importKey("raw", deBase64(cfg.k), "AES-GCM", false, ["encrypt", "decrypt"]); }
  async function chiffrer(cfg, octets) {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await cle(cfg), await flux(octets, new CompressionStream("gzip"))));
    const tout = new Uint8Array(12 + c.length); tout.set(nonce); tout.set(c, 12);
    return enBase64(tout);
  }
  async function dechiffrer(cfg, texte) {
    const b = deBase64(texte.trim());
    let clair;
    try { clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, await cle(cfg), b.subarray(12)); }
    catch { throw new Error("données illisibles : relie à nouveau l'iPhone avec le code de l'ordinateur"); }
    return flux(new Uint8Array(clair), new DecompressionStream("gzip"));
  }
  async function github(cfg, methode, chemin, corps) {
    const r = await fetchReseau(API + chemin, { method: methode, headers: { Authorization: `Bearer ${cfg.t}`, Accept: "application/vnd.github+json",
      ...(corps ? { "Content-Type": "application/json" } : {}) }, body: corps ? JSON.stringify(corps) : undefined }).catch(() => null);
    if (!r) throw new Error("pas de connexion");
    if (r.status === 403) {  // jeton sans droit, ou GitHub qui limite le nombre d'appels (passager)
      const message = String((await r.json().catch(() => ({}))).message || "");
      if (/rate limit/i.test(message) || r.headers.get("x-ratelimit-remaining") === "0")
        throw new Error("GitHub limite les synchronisations pour l'instant : réessaie dans une heure, rien n'est perdu");
    }
    if (r.status === 401 || r.status === 403) throw new Error("GitHub refuse le jeton : relie à nouveau l'iPhone");
    if (r.status === 404) throw new Error("le gist de synchronisation n'existe plus : relie à nouveau l'iPhone");
    if (!r.ok) throw new Error(`GitHub a répondu ${r.status}`);
    return r.json();
  }
  async function local(methode, chemin, corps) {
    const r = await servir(methode, new URL(chemin, location.href), corps === undefined ? null : JSON.stringify(corps));
    return r;
  }
  /* La base entière part au plus toutes les 10 minutes (chaque page lue par l'extension la change : un envoi à chaque
     fois fait vite atteindre la limite de GitHub) ; « Synchroniser maintenant » l'envoie tout de suite. Après un refus
     de GitHub pour trop d'appels, plus rien pendant 15 minutes : réessayer prolonge la pause. */
  const ENVOI_BASE_MIN = 10 * 60 * 1000, PAUSE_LIMITE = 15 * 60 * 1000;
  async function cycleSynchro(forcer = false) {
    let cfg = lireCfg();
    if (!cfg.g) return;
    if (!forcer && cfg.pause && Date.now() < cfg.pause) throw new Error(`GitHub limite les synchronisations : nouvel essai après ${new Date(cfg.pause).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}, rien n'est perdu`);
    const g = await github(cfg, "GET", `/gists/${cfg.g}`);
    // Les bases des ordinateurs : celui qui a créé la synchronisation (FICHIER_PC) et ceux qui l'ont rejointe
    // (suivi-paris-pc-xxxxxx.bin, suivi_paris/synchro.py).
    const pcs = { ...(cfg.pcs || {}) };
    if (cfg.pc && !pcs[FICHIER_PC]) pcs[FICHIER_PC] = cfg.pc;  // réglage d'avant la synchronisation à plusieurs PC
    for (const [nom, f] of Object.entries(g.files || {}).sort()) {
      if (!/^suivi-paris-pc(-[0-9a-f]{6})?\.bin$/.test(nom) || f.content === "vide" || f.raw_url === pcs[nom]) continue;
      const texte = f.truncated ? await (await fetchReseau(f.raw_url)).text() : f.content;
      const base = await dechiffrer(cfg, texte);
      const r = await local("POST", "/api/fusionner", { base: enBase64(base) });
      if (!r.ok) throw new Error((await r.json()).erreur || "fusion impossible");
      const bilan = await r.json();
      pcs[nom] = f.raw_url;
      cfg = garderCfg({ pcs, recu_le: new Date().toISOString(), pc_vu_le: g.updated_at });
      if (bilan.paris_nouveaux || bilan.paris_mis_a_jour || bilan.comptes_nouveaux || bilan.mouvements_nouveaux) {
        window.dispatchEvent(new CustomEvent("suivi-paris-synchro", { detail: bilan }));
      }
    }
    await viderBoite(cfg, g);
    const base = new Uint8Array(await (await local("GET", "/api/sauvegarde.db")).arrayBuffer());
    const empreinte = enBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", base)));
    const recent = cfg.envoye_le && Date.now() - new Date(cfg.envoye_le).getTime() < ENVOI_BASE_MIN;
    if (empreinte !== cfg.empreinte && (forcer || !recent)) {
      await github(cfg, "PATCH", `/gists/${cfg.g}`, { files: { [FICHIER_IPHONE]: { content: await chiffrer(cfg, base) } } });
      cfg = garderCfg({ empreinte, envoye_le: new Date().toISOString() });
    }
    // La liste des comptes (site, nom) : l'extension, sans appli qui lui réponde, demande ainsi sur quel compte on est.
    const comptes = ((await (await local("GET", "/api/etat")).json()).comptes || [])
      .map((c) => ({ id: c.id, bookmaker: c.bookmaker, nom: c.nom }));
    const texteComptes = JSON.stringify(comptes);
    if (texteComptes !== cfg.comptes) {
      await github(cfg, "PATCH", `/gists/${cfg.g}`, { files: { "suivi-paris-comptes.bin": { content: await chiffrer(cfg, new TextEncoder().encode(texteComptes)) } } });
      garderCfg({ comptes: texteComptes });
    }
  }
  /* La boîte : les pages que l'extension (Orion sur l'iPhone, ou Chrome sans l'appli de l'ordinateur) a déposées,
     chiffrées. Enregistrées ici comme si l'extension les envoyait, puis retirées (sauf compte à choisir). */
  const FICHIER_BOITE = "suivi-paris-boite.bin";
  const BOITES = /^suivi-paris-boite(-[0-9a-z]+)?\.bin$/;  // un fichier par envoi depuis l'extension 1.32 (synchro.py)
  const FICHIER_ACCUSES = "suivi-paris-accuses.bin";
  const ROUTES_BOITE = { page: "/api/extension/importer", solde: "/api/extension/solde", mouvements: "/api/extension/mouvements" };
  async function lirePages(cfg, f) {
    if (!f || f.content === "vide") return [];
    const texte = f.truncated ? await (await fetchReseau(f.raw_url)).text() : f.content;
    return JSON.parse(new TextDecoder().decode(await dechiffrer(cfg, texte)));
  }
  async function viderBoite(cfg, g) {
    const pages = [];
    for (const [nom, f] of Object.entries(g.files || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (BOITES.test(nom)) pages.push(...await lirePages(cfg, f).catch(() => []));  // un envoi illisible ne bloque pas les autres
    }
    if (!pages.length) return;
    const traitees = new Set();
    const accuses = [];  // ce que l'appli a fait de chaque page, lu par l'extension (suivi-paris-accuses.bin)
    let nouveaux = 0;
    for (const p of pages) {
      const corps = { texte: p.texte, bookmaker: p.bookmaker, capture_le: p.capture_le, url: p.url, compte_id: p.compte_id || null, compte_nom: p.compte_nom || null };
      let r = {};
      try { r = await (await local("POST", ROUTES_BOITE[p.type || "page"] || ROUTES_BOITE.page, corps)).json(); } catch { r = { statut: "erreur" }; }
      if (r.statut !== "choisir_compte" && r.statut !== "aucun_compte") {
        traitees.add(p.id);
        accuses.push({ id: p.id, type: p.type || "page", bookmaker: p.bookmaker, statut: r.statut, compte: r.compte || null,
          nouveaux: r.nouveaux || 0, mis_a_jour: r.mis_a_jour || 0, deja_connus: r.deja_connus || 0, solde: r.solde ?? null,
          details: (r.details || []).slice(0, 25), le: new Date().toISOString() });
      }
      nouveaux += r.nouveaux || 0;
    }
    if (!traitees.size) return;
    const g2 = await github(cfg, "GET", `/gists/${cfg.g}`);  // relue : l'extension a pu déposer entre-temps
    const fichiers = {};
    for (const [nom, f] of Object.entries(g2.files || {})) {
      if (!BOITES.test(nom)) continue;
      const actuelles = await lirePages(cfg, f).catch(() => []);
      const reste = actuelles.filter((p) => !traitees.has(p.id));
      if (reste.length === actuelles.length) continue;
      // Tout lu : le fichier de cet envoi est supprimé (l'ancienne boîte, elle, est marquée « vide »).
      fichiers[nom] = reste.length ? { content: await chiffrer(cfg, new TextEncoder().encode(JSON.stringify(reste))) }
        : nom === FICHIER_BOITE ? { content: "vide" } : null;
    }
    try {  // les accusés : un souci de lecture ne bloque pas la boîte
      const anciens = await lirePages(cfg, (g2.files || {})[FICHIER_ACCUSES]);
      fichiers[FICHIER_ACCUSES] = { content: await chiffrer(cfg, new TextEncoder().encode(JSON.stringify([...accuses, ...anciens].slice(0, 60)))) };
    } catch { /* gardés pour la prochaine fois */ }
    await github(cfg, "PATCH", `/gists/${cfg.g}`, { files: fichiers });
    window.dispatchEvent(new CustomEvent("suivi-paris-synchro", { detail: { paris_nouveaux: nouveaux, paris_mis_a_jour: 0, boite: traitees.size } }));
  }
  function synchroniser(forcer = false) {
    if (!lireCfg().g || synchroEnCours) return synchroEnCours;
    synchroEnCours = cycleSynchro(forcer).then(() => { erreurSynchro = null; garderCfg({ pause: 0 }); }, (e) => {
      erreurSynchro = String(e.message || e);
      if (/limite/i.test(erreurSynchro) && !(lireCfg().pause > Date.now())) garderCfg({ pause: Date.now() + PAUSE_LIMITE });
    })
      .finally(() => { synchroEnCours = null; });
    return synchroEnCours;
  }
  function synchroBientot() { clearTimeout(minuteurSynchro); minuteurSynchro = setTimeout(synchroniser, 5000); }
  pret.then(() => {
    synchroniser();
    setInterval(() => { if (document.visibilityState === "visible") synchroniser(); }, 90000);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") synchroniser(); });
  });
  // Les routes de la synchronisation, côté iPhone : servies ici (le Python n'en sait rien).
  function etatSynchro() {
    const c = lireCfg();
    return { actif: Boolean(c.g), mobile: true, envoye_le: c.envoye_le || null, recu_le: c.recu_le || null,
      pc_vu_le: c.pc_vu_le || null, erreur: erreurSynchro, possible: Boolean(window.crypto && crypto.subtle && window.CompressionStream) };
  }
  async function routeSynchro(methode, url, corps) {
    const json = (o, statut = 200) => new Response(JSON.stringify(o), { status: statut, headers: { "Content-Type": "application/json" } });
    if (methode === "GET") return json(etatSynchro());
    const c = corps ? JSON.parse(corps) : {};
    if (url.pathname.endsWith("/desactiver")) { try { localStorage.removeItem("synchro"); } catch { /* rien */ } return json(etatSynchro()); }
    if (!url.pathname.endsWith("/maintenant")) {
      const code = String(c.code || "").trim();
      let lien;
      try { lien = JSON.parse(atob(code.replace(/^SP1-/, "").replace(/-/g, "+").replace(/_/g, "/"))); } catch { lien = null; }
      if (!lien || !lien.g || !lien.t || !lien.k) return json({ erreur: "Code de liaison illisible : recopie-le depuis l'ordinateur (Mes données)." }, 400);
      try { localStorage.removeItem("synchro"); } catch { /* rien */ }
      garderCfg(lien);
    }
    await synchroniser(true);  // « Synchroniser maintenant », ou une nouvelle liaison : tout part, pause levée
    return erreurSynchro ? json({ erreur: `Synchronisation : ${erreurSynchro}` }, 400) : json(etatSynchro());
  }

  // Les appels de app.js à « /api/… » sont servis ici ; le reste (fichiers de l'appli) passe normalement.
  const fetchReseau = window.fetch.bind(window);
  window.fetch = async (entree, options = {}) => {
    const url = new URL(typeof entree === "string" ? entree : entree.url, location.href);
    if (!/\/api\//.test(url.pathname)) return fetchReseau(entree, options);
    if (/\/api\/synchro/.test(url.pathname)) return routeSynchro((options.method || "GET").toUpperCase(), url, options.body);
    return servir((options.method || "GET").toUpperCase(), url, options.body);
  };

  // Les liens de téléchargement (sauvegarde, CSV, page publique) : le fichier passe par le menu de partage.
  document.addEventListener("click", async (e) => {
    const a = e.target.closest("a[href*='/api/']");
    if (!a) return;
    e.preventDefault();
    const r = await window.fetch(a.getAttribute("href"));
    const nom = (/filename="([^"]+)"/.exec(r.headers.get("Content-Disposition") || "") || [])[1] || "suivi-paris";
    const fichier = new File([await r.blob()], nom, { type: r.headers.get("Content-Type") || "application/octet-stream" });
    if (navigator.canShare && navigator.canShare({ files: [fichier] })) {
      try { await navigator.share({ files: [fichier], title: nom }); return; } catch (err) { if (err && err.name === "AbortError") return; }
    }
    const lien = document.createElement("a");
    lien.href = URL.createObjectURL(fichier);
    lien.download = nom;
    lien.click();
    setTimeout(() => URL.revokeObjectURL(lien.href), 10000);
  }, true);
})();
