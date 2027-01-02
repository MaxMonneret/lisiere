'use strict';
// Boucles qui évitent les chasses signalées, suivi, détour et envoi vers Garmin.
// Chargé avant app.js : rien ici ne s'exécute avant brancherParcours().

const CALCUL = 'https://valhalla1.openstreetmap.de/route'; // serveur public FOSSGIS : 1 demande par seconde
const MARGE_M = 80;            // distance gardée autour d'une zone signalée
const PERIMETRE_MAX = 9000;    // le serveur limite la longueur totale des zones à éviter
const PAS_M = 25;              // espacement des points d'un parcours

let parcours = null;           // { nom, pts: [[lat, lng]], m, virages, origine }
let idees = [];
let avancee = 0;
let calculEnCours = false;
let dernierCalcul = 0;
let essaiDetour = 0;
const traitees = new Set();    // zones déjà annoncées sur ce parcours

// ---------- Géométrie ----------
function metres(a, b) {
  const x = (b[1] - a[1]) * Math.cos((a[0] + b[0]) * Math.PI / 360), y = b[0] - a[0];
  return Math.hypot(x, y) * 111195;
}
const longueur = (pts) => pts.reduce((s, p, i) => i ? s + metres(pts[i - 1], p) : 0, 0);
function pointA(o, cap, m) {
  const r = cap * Math.PI / 180;
  return [o[0] + m * Math.cos(r) / 111195, o[1] + m * Math.sin(r) / (111195 * Math.cos(o[0] * Math.PI / 180))];
}
function resserrer(pts) {
  const r = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const n = Math.ceil(metres(pts[i - 1], pts[i]) / PAS_M);
    for (let k = 1; k <= n; k++) r.push([0, 1].map((c) => pts[i - 1][c] + (pts[i][c] - pts[i - 1][c]) * k / n));
  }
  return r;
}
// Retire les allers-retours dans les impasses : A B C B A devient A.
function sansImpasses(pts) {
  const r = [];
  const egal = (a, b) => a && a[0] === b[0] && a[1] === b[1];
  for (const p of pts) {
    if (egal(r.at(-1), p)) continue;
    if (r.length > 2 && egal(r.at(-2), p)) r.pop(); else r.push(p);
  }
  return r;
}
function decoder(s) { // tracé compressé du serveur, 6 décimales
  const r = [];
  let i = 0, lat = 0, lng = 0;
  const lire = () => {
    let v = 0, d = 0, o;
    do { o = s.charCodeAt(i++) - 63; v |= (o & 31) << d; d += 5; } while (o >= 32);
    return v & 1 ? ~(v >> 1) : v >> 1;
  };
  while (i < s.length) { lat += lire(); lng += lire(); r.push([lat / 1e6, lng / 1e6]); }
  return r;
}
const touche = (p, z) => metres(p, [z.lat, z.lng]) < TYPES[z.type].rayon;
const traverse = (pts, liste) => liste.filter((z) => pts.some((p) => touche(p, z)));

// ---------- Calcul ----------
function zonesAEviter(depart, liste) {
  let reste = PERIMETRE_MAX;
  const r = [];
  for (const z of [...liste].sort((a, b) => metres(depart, [a.lat, a.lng]) - metres(depart, [b.lat, b.lng]))) {
    const rayon = TYPES[z.type].rayon + MARGE_M;
    if (metres(depart, [z.lat, z.lng]) < rayon || reste < rayon * 6.3) continue;
    reste -= rayon * 6.3;
    const cercle = Array.from({ length: 12 }, (_, i) => pointA([z.lat, z.lng], i * 30, rayon / 0.96).reverse());
    r.push([...cercle, cercle[0]]);
  }
  return r;
}
async function calculer(points, liste) {
  const attendre = dernierCalcul + 1100 - Date.now();
  if (attendre > 0) await new Promise((f) => setTimeout(f, attendre));
  dernierCalcul = Date.now();
  const demande = {
    locations: points.map((p, i) => ({ lat: +p[0].toFixed(5), lon: +p[1].toFixed(5), type: i && i < points.length - 1 ? 'through' : 'break' })),
    costing: 'pedestrian',
    costing_options: { pedestrian: { use_tracks: 1, walkway_factor: 0.8, max_hiking_difficulty: 2, use_ferry: 0 } },
    exclude_polygons: zonesAEviter(points[0], liste),
    directions_options: { language: 'fr-FR', units: 'kilometers' }
  };
  const url = `${CALCUL}?json=${encodeURIComponent(JSON.stringify(demande))}`;
  let statut, d;
  if (natif) {
    const r = await CapacitorHttp.get({ url, headers: { 'User-Agent': 'Promenons-nous (github.com/MaxMonneret/lisiere)' }, connectTimeout: 10000, readTimeout: 20000 });
    statut = r.status; d = r.data;
  } else {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    statut = r.status; d = await r.text();
  }
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = null; } }
  if (statut === 400) return null; // aucun chemin possible ici
  if (statut !== 200 || !d?.trip) throw new Error(`Calcul ${statut}`);
  const pts = [], virages = [];
  for (const l of d.trip.legs) {
    const s = decoder(l.shape);
    for (const m of l.maneuvers) if (m.type > 6) virages.push({ lat: s[m.begin_shape_index][0], lng: s[m.begin_shape_index][1], texte: m.instruction });
    pts.push(...s);
  }
  return { pts, virages };
}
async function boucle(depart, km, cap, liste) {
  let rayon = km * 1000 / (2 * Math.PI * 1.25), meilleure = null;
  for (let essai = 0; essai < 3; essai++) {
    const centre = pointA(depart, cap, rayon);
    const r = await calculer([depart, ...[270, 0, 90].map((a) => pointA(centre, cap + a, rayon)), depart], liste);
    if (!r) { // un point de passage est tombé dans une zone : on tourne un peu
      if (meilleure) break;
      cap += 40;
      continue;
    }
    const pts = sansImpasses(r.pts), m = longueur(pts);
    if (pts.length > 3 && (!meilleure || Math.abs(m - km * 1000) < Math.abs(meilleure.m - km * 1000))) meilleure = { pts, m };
    if (Math.abs(m / (km * 1000) - 1) < 0.12 || m < 200) break;
    rayon *= Math.min(1.8, Math.max(0.5, km * 1000 / m));
  }
  return meilleure && { ...meilleure, cap: cap % 360 };
}

const CAPS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
const versLe = (cap) => `vers ${/^[eo]/.test(CAPS[Math.round(cap / 45) % 8]) ? "l'" : 'le '}${CAPS[Math.round(cap / 45) % 8]}`;

async function proposer(km) {
  if (calculEnCours) return;
  if (!position || Date.now() - position.le > POSITION_MAX) return dire('Position GPS introuvable pour le moment. Réessaie dans quelques secondes.');
  const depart = [position.lat, position.lng];
  const liste = actives();
  if (liste.some((z) => touche(depart, z))) return dire("Tu es dans une zone de chasse signalée. Éloigne-toi avant de choisir un parcours.");
  calculEnCours = true;
  idees = []; choisirIdee(null);
  document.querySelectorAll('#km button').forEach((b) => { b.setAttribute('aria-pressed', Number(b.value) === km); b.disabled = true; });
  const info = $('parcours-info');
  let souvent = [], panne = false;
  try {
    if (new Date().getDay() === 0) {
      souvent = (await rpc('dimanches', carre(Math.round(depart[0] * 50) / 50, Math.round(depart[1] * 50) / 50, km)).catch(() => [])).filter((s) => Number(s.nb) >= 3);
    }
    const debut = Math.random() * 360;
    for (let i = 0; i < 3; i++) {
      info.textContent = `Recherche de la boucle ${i + 1} sur 3…`;
      const cap = (debut + i * 120) % 360;
      const b = await boucle(depart, km, cap, liste);
      if (!b || b.m < km * 600 || b.m > km * 1500 || traverse(b.pts, liste).length) continue;
      const pts = resserrer(b.pts);
      idees.push({
        nom: `Boucle ${versLe(b.cap)}`, pts, m: b.m, virages: [],
        note: souvent.some((s) => pts.some((p) => metres(p, [s.lat, s.lng]) < 550)) ? 'Passe par un secteur souvent signalé le dimanche'
          : liste.length ? 'Évite les chasses signalées en ce moment' : 'Aucune chasse signalée sur ce parcours'
      });
      dessinerIdees();
    }
  } catch { panne = true; }
  calculEnCours = false;
  document.querySelectorAll('#km button').forEach((b) => { b.disabled = false; });
  info.textContent = idees.length ? 'Touche une boucle pour la choisir. Vérifie-la sur la carte : un chemin peut être privé ou fermé.'
    : panne ? 'Le calcul ne répond pas. Vérifie ton réseau et réessaie.' : "Pas de boucle trouvée ici. Essaie une autre distance ou pars d'un autre endroit.";
}

// ---------- Affichage ----------
function dessinerParcours() {
  coucheParcours.clearLayers();
  if (ecran === 'dimanche') return;
  const trait = (p, style) => L.polyline(p.pts, { interactive: false, ...style }).addTo(coucheParcours);
  if (ecran === 'parcours') for (const i of idees) if (i !== parcours) trait(i, { color: '#6b7568', weight: 4, opacity: 0.8 });
  if (parcours) { trait(parcours, { color: '#fff', weight: 9 }); trait(parcours, { color: '#1b5fc1', weight: 5 }); }
}
function dessinerIdees() {
  const liste = parcours ? [parcours] : idees;
  $('idees').replaceChildren(...liste.map((p) => {
    const b = document.createElement('button'), g = document.createElement('span'), n = document.createElement('small'), d = document.createElement('span');
    g.textContent = p.nom; n.textContent = p.note; d.textContent = `${km(p.m)}\u00a0km`;
    g.append(n); b.append(g, d);
    b.setAttribute('aria-pressed', p === parcours);
    b.onclick = () => choisirIdee(p);
    return b;
  }));
  $('parcours-actions').hidden = !parcours;
  $('parcours-choix').hidden = $('parcours-info').hidden = $('parcours-import').hidden = Boolean(parcours);
  $('courir').hidden = enSortie;
  $('parcours-titre').textContent = parcours ? 'Ton parcours' : 'Un parcours sans chasse signalée';
  dessinerParcours();
  const pts = (parcours ? [parcours] : idees).flatMap((p) => p.pts);
  if (pts.length && ecran === 'parcours') {
    suivre = false;
    carte.fitBounds(L.latLngBounds(pts), { paddingTopLeft: [20, 130], paddingBottomRight: [20, Math.min(innerHeight * 0.5, $('p-parcours').offsetHeight + 15)] });
  }
}
function choisirIdee(p) {
  parcours = p;
  avancee = 0; traitees.clear();
  memoire.ecrire('parcours', p);
  dessinerIdees();
}
function ouvrirParcours() {
  montrer('parcours');
  if (!calculEnCours) $('parcours-info').textContent = idees.length ? 'Touche une boucle pour la choisir.' : "Choisis une distance : l'appli cherche trois boucles qui évitent les chasses signalées.";
  dessinerIdees();
}

// ---------- Suivi et détour ----------
function prevenir(titre, texte) {
  if (natif) Notifs.schedule({ notifications: [{ id: Math.floor(Math.random() * 2e9), title: titre, body: texte, channelId: 'alertes' }] }).catch(() => {});
  else { dire(`${titre}. ${texte}`); navigator.vibrate?.([300, 150, 300]); biper(); }
}
function suivreParcours() {
  if (!parcours || !enSortie || !position) return;
  const ici = [position.lat, position.lng], pts = parcours.pts;
  const plusProche = (de, a) => {
    let n = -1, d = Infinity;
    for (let i = de; i < Math.min(a, pts.length); i++) { const e = metres(ici, pts[i]); if (e < d) { d = e; n = i; } }
    return { n, d };
  };
  // D'abord un peu devant soi : sur une boucle, le départ et l'arrivée se touchent.
  const devant = plusProche(avancee, avancee + 40);
  if (devant.d < 60) avancee = devant.n;
  else { const p = plusProche(avancee, pts.length); if (p.d < 60) avancee = p.n; }

  const v = parcours.virages.findIndex((x) => !x.fait && metres(ici, [x.lat, x.lng]) < 45);
  if (v >= 0) {
    for (let i = 0; i <= v; i++) parcours.virages[i].fait = true;
    prevenir('Détour', parcours.virages[v].texte);
  }
  verifierParcours();
}
function verifierParcours() {
  if (!parcours || !enSortie || !position || calculEnCours || Date.now() - essaiDetour < 60000) return;
  const suite = parcours.pts.slice(avancee);
  const nouvelles = traverse(suite, actives().filter((z) => !z.mien && !traitees.has(z.id)));
  if (nouvelles.length) detourner(nouvelles);
}
async function detourner(nouvelles) {
  calculEnCours = true;
  essaiDetour = Date.now();
  const ancien = parcours;
  const suite = parcours.pts.slice(avancee);
  const liste = actives().filter((z) => !z.mien);
  const ici = [position.lat, position.lng];
  const bloque = (p) => liste.some((z) => metres(p, [z.lat, z.lng]) < TYPES[z.type].rayon + MARGE_M);
  const iZone = suite.findIndex((p) => nouvelles.some((z) => touche(p, z)));
  const loin = longueur(suite.slice(0, iZone + 1));
  const dist = loin < 1000 ? `${Math.max(50, Math.round(loin / 50) * 50)}\u00a0m` : `${km(loin)}\u00a0km`;
  const titre = loin < 50 ? 'Ton parcours entre dans une zone signalée' : `Chasse sur ton parcours, dans ${dist}`;
  let texte, trouve = false;
  try {
    // On garde les morceaux libres et on recalcule seulement les passages bloqués.
    const pts = [], virages = [];
    let i = 0, calculs = 0;
    while (i < suite.length) {
      if (!bloque(suite[i])) { pts.push(suite[i++]); continue; }
      let fin = i;
      while (fin < suite.length && bloque(suite[fin])) fin++;
      // Rejoindre un peu après la zone ; si l'arrivée est dedans, s'arrêter avant.
      if (fin >= suite.length) break;
      if (++calculs > 4) throw new Error('trop de zones');
      // Détour depuis ici s'il commence bientôt, sinon depuis le dernier point libre.
      const de = pts.length * PAS_M < 300 ? ici : pts.at(-1);
      if (de === ici) pts.length = 0;
      const r = await calculer([de, suite[fin]], liste);
      if (!r || traverse(r.pts, liste.filter((z) => !touche(de, z))).length) throw new Refus('aucun');
      pts.push(...resserrer(r.pts));
      virages.push(...r.virages, { lat: suite[fin][0], lng: suite[fin][1], texte: 'Tu retrouves ton parcours.' });
      i = fin;
    }
    if (parcours !== ancien) return;
    const ecart = longueur(pts) - longueur(suite);
    const arrete = pts.length && metres(pts.at(-1), suite.at(-1)) > 100;
    parcours = { ...ancien, pts, m: longueur(pts), virages, origine: ancien.origine ?? ancien.pts, note: 'Parcours modifié pour éviter une chasse' };
    avancee = 0;
    trouve = true;
    texte = virages.length ? `Détour prêt, ${ecart >= 0 ? '+' : '−'}${Math.abs(Math.round(ecart / 50) * 50)}\u00a0m. ${virages[0].texte}` : 'Le parcours a été raccourci.';
    if (arrete) texte += " L'arrivée est dans la zone : le parcours s'arrête avant.";
    memoire.ecrire('parcours', parcours);
    for (const z of traverse(suite, liste)) traitees.add(z.id);
  } catch (e) {
    if (parcours !== ancien) return;
    texte = e instanceof Refus ? 'Aucun détour trouvé. Fais demi-tour ou contourne la zone à distance.' : "Le détour n'a pas pu être calculé. Ne va pas plus loin sur ce parcours sans vérifier.";
    if (e instanceof Refus) for (const z of nouvelles) traitees.add(z.id);
  } finally { calculEnCours = false; }
  for (const z of nouvelles) if (!alertees.has(z.id)) {
    alertees.add(z.id);
    if (trace) trace.alertes++;
    rpc('prevenu', { p_id: z.id, p_jeton: jeton }).catch(() => {});
  }
  $('detour-titre').textContent = titre;
  $('detour-texte').textContent = texte;
  $('detour-annuler').hidden = !trouve;
  montrer('detour');
  prevenir(titre, texte);
}
function revenirOrigine() {
  if (parcours?.origine) {
    parcours = { ...parcours, pts: parcours.origine, m: longueur(parcours.origine), virages: [], origine: undefined, note: 'Parcours de départ' };
    avancee = 0;
    memoire.ecrire('parcours', parcours);
  }
  montrer('accueil');
  dire('Parcours de départ remis. Il traverse une zone de chasse signalée.');
}

// ---------- GPX et Garmin ----------
function gpx(p) {
  const x = (s) => s.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Promenons-nous" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${x(p.nom)}</name></metadata>\n<trk><name>${x(p.nom)}</name><type>running</type><trkseg>\n${
    p.pts.map((q) => `<trkpt lat="${q[0].toFixed(6)}" lon="${q[1].toFixed(6)}"/>`).join('\n')}\n</trkseg></trk>\n</gpx>\n`;
}
async function envoyerGarmin() {
  if (!parcours) return;
  const fichier = `promenons-nous-${km(parcours.m).replace(',', '-')}km.gpx`, texte = gpx(parcours);
  try {
    if (natif) {
      if (!Capacitor.isPluginAvailable('FileOpener') || !Capacitor.isPluginAvailable('Filesystem')) {
        return dire("Pour envoyer vers Garmin, réinstalle l'appli depuis la page de Promenons-nous.");
      }
      const { uri } = await registerPlugin('Filesystem').writeFile({ path: fichier, data: texte, directory: 'CACHE', encoding: 'utf8' });
      await registerPlugin('FileOpener').openFile({ path: uri, mimeType: 'application/gpx+xml' });
    } else {
      const f = new File([texte], fichier, { type: 'application/gpx+xml' });
      if (navigator.canShare?.({ files: [f] })) await navigator.share({ files: [f] });
      else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(f); a.download = fichier; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
    }
    montrer('garmin');
  } catch (e) {
    if (e?.name === 'AbortError') return;
    dire("Aucune appli n'a pu ouvrir le parcours. Vérifie que Garmin Connect est installée.");
  }
}
async function importerGPX(f) {
  if (!f) return;
  try {
    if (f.size > 20e6) throw new Error();
    const d = new DOMParser().parseFromString(await f.text(), 'application/xml');
    let n = [...d.getElementsByTagNameNS('*', 'trkpt')];
    if (!n.length) n = [...d.getElementsByTagNameNS('*', 'rtept')];
    const pts = n.map((e) => [parseFloat(e.getAttribute('lat')), parseFloat(e.getAttribute('lon'))]).filter((p) => Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180);
    const m = longueur(pts);
    if (pts.length < 2 || m < 100 || m > 200000) throw new Error();
    const nom = (d.getElementsByTagNameNS('*', 'name')[0]?.textContent.trim() || 'Parcours importé').slice(0, 60);
    const p = { nom, pts: resserrer(pts), m, virages: [] };
    const sur = traverse(p.pts, actives()).length;
    p.note = sur ? `Attention : traverse ${sur > 1 ? `${sur} zones signalées` : 'une zone signalée'}` : 'Importé, aucune chasse signalée dessus';
    idees = [];
    choisirIdee(p);
  } catch { dire("Ce fichier n'est pas un parcours GPX lisible."); }
}

function brancherParcours() {
  const p = memoire.lire('parcours', null);
  if (Array.isArray(p?.pts) && p.pts.length > 1) parcours = p;
  for (const n of [3, 5, 8, 10, 15]) {
    const b = document.createElement('button');
    b.value = n; b.textContent = `${n}\u00a0km`; b.setAttribute('aria-pressed', 'false');
    b.onclick = () => proposer(n);
    $('km').append(b);
  }
  $('parcours').onclick = ouvrirParcours;
  $('garmin').onclick = envoyerGarmin;
  $('courir').onclick = async () => { if (!enSortie) await basculerSortie(); if (enSortie) { suivre = true; montrer('accueil'); } };
  $('retirer').onclick = () => { choisirIdee(null); ouvrirParcours(); };
  $('detour-annuler').onclick = revenirOrigine;
  $('gpx').onchange = (e) => { importerGPX(e.target.files[0]); e.target.value = ''; };
}
