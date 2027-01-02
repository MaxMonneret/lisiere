'use strict';

const TYPES = {
  panneau: { nom: 'Panneau de battue', rayon: 300, icone: 'M12 3l10 17H2L12 3zM12 10v4M12 17v.1' },
  chasseurs: { nom: 'Chasseurs postés', rayon: 300, icone: 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c0-5 3-7 8-7s8 2 8 7' },
  tirs: { nom: 'Coups de feu', rayon: 600, icone: 'M4 9v6h4l5 4V5L8 9H4zM16.5 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12' },
  chiens: { nom: 'Chiens en action', rayon: 300, icone: 'M12 12c-3 0-5 3-5 5s2 3 5 2c3 1 5 0 5-2s-2-5-5-2zM5 11v.1M9 6v.1M15 6v.1M19 11v.1' }
};
const ALERTE_M = 500;      // distance au bord de la zone qui déclenche l'alerte
const AVIS_M = 1000;       // il faut être à moins de 1 km pour donner son avis
const PRECISION_M = 300;   // au-delà, la position est trop floue pour signaler
const POSITION_MAX = 120000; // une position de plus de 2 min n'est plus utilisée pour signaler

const $ = (id) => document.getElementById(id);
const { registerPlugin, CapacitorHttp, Capacitor } = capacitorExports;
const natif = Capacitor.isNativePlatform();
const GPS = registerPlugin('BackgroundGeolocation');
const Notifs = registerPlugin('LocalNotifications');
const Maj = registerPlugin('CapacitorUpdater');

// ---------- Mémoire du téléphone ----------
const memoire = {
  lire(cle, defaut) { try { return JSON.parse(localStorage.getItem(`promenons-nous.${cle}`)) ?? defaut; } catch { return defaut; } },
  ecrire(cle, v) { try { localStorage.setItem(`promenons-nous.${cle}`, JSON.stringify(v)); } catch { /* stockage indisponible */ } }
};
let jeton = memoire.lire('jeton', null);
if (!jeton) { jeton = crypto.randomUUID(); memoire.ecrire('jeton', jeton); }
let attente = memoire.lire('attente', []); // signalements pas encore envoyés

// ---------- Serveur ----------
class Refus extends Error {}
const configure = Boolean(window.CONFIG?.url && window.CONFIG?.cle);

async function rpc(fonction, donnees) {
  if (!configure) throw new Refus("Le serveur n'est pas encore configuré.");
  const url = `${CONFIG.url}/rest/v1/rpc/${fonction}`;
  const headers = { apikey: CONFIG.cle, 'Content-Type': 'application/json' };
  let statut, corps;
  if (natif) { // requête native : Android ne la ralentit pas écran verrouillé
    const r = await CapacitorHttp.post({ url, headers, data: donnees, connectTimeout: 10000, readTimeout: 10000 });
    statut = r.status; corps = r.data;
  } else {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(donnees), signal: AbortSignal.timeout(10000) });
    statut = r.status; corps = await r.text();
  }
  if (typeof corps === 'string' && corps) { try { corps = JSON.parse(corps); } catch { corps = null; } }
  if (statut === 400 || statut === 404) throw new Refus(corps?.code === 'P0001' ? corps.message : 'Le serveur a refusé la demande.');
  if (statut < 200 || statut > 299) throw new Error(`Erreur ${statut}`);
  return corps;
}

// ---------- Carte ----------
const vue = memoire.lire('vue', { lat: 46.8, lng: 2.5, z: 6 });
const carte = L.map('carte', { zoomControl: false, minZoom: 5, maxZoom: 18 }).setView([vue.lat, vue.lng], vue.z);
carte.attributionControl.setPrefix('');
L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
  { maxZoom: 18, attribution: '© IGN Géoplateforme' }).addTo(carte);
const coucheZones = L.layerGroup().addTo(carte);
const coucheParcours = L.layerGroup().addTo(carte);
const coucheMoi = L.layerGroup().addTo(carte);

// ---------- État ----------
let position = null;       // { lat, lng, precision, le }
let zones = new Map();
let ecran = 'accueil';
let choisie = null;        // identifiant de la zone ouverte
let dernierEnvoi = null;
let majOk = null;          // heure du dernier chargement réussi
let dernierChargement = 0;
let enSortie = false;
let suivre = true;
let veilleur = null;
const alertees = new Set();

const PANNEAUX = ['accueil', 'parcours', 'garmin', 'detour', 'bienvenue', 'types', 'envoye', 'zone', 'dimanche', 'activite', 'bilan', 'infos', 'alerte'];
function montrer(nom) {
  ecran = nom;
  for (const p of PANNEAUX) $(`p-${p}`).hidden = p !== nom;
  $('o-direct').setAttribute('aria-pressed', nom !== 'dimanche' && nom !== 'activite');
  $('o-dimanche').setAttribute('aria-pressed', nom === 'dimanche');
  $('o-activite').setAttribute('aria-pressed', nom === 'activite');
  dessiner();
  dessinerParcours();
}
let minuterie;
function dire(texte) {
  $('message').textContent = texte;
  $('message').hidden = false;
  clearTimeout(minuterie);
  minuterie = setTimeout(() => { $('message').hidden = true; }, 5000);
}

const heure = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const signe = (z) => `${heure(z.vu_le ?? z.dernier_vu)} par ${z.mien ? 'toi' : z.pseudo || 'un anonyme'}`;
const auBord = (z) => position ? Math.max(0, carte.distance([position.lat, position.lng], [z.lat, z.lng]) - TYPES[z.type].rayon) : null;
function distance(z) {
  const d = auBord(z);
  if (d === null) return '';
  if (d === 0) return 'Ici';
  return d < 1000 ? `${Math.max(50, Math.round(d / 50) * 50)}\u00a0m` : `${(d / 1000).toFixed(1).replace('.', ',')}\u00a0km`;
}
const avis = (z) => z.enAttente ? 'En attente de réseau'
  : z.confirmations > 1 ? `Confirmé par ${z.confirmations} personnes`
  : z.confirmations === 1 ? 'Confirmé par 1 personne' : 'Pas encore confirmé';

function actives() {
  const t = Date.now();
  const locales = attente.map((a) => ({
    id: a.p_id, type: a.p_type, lat: a.p_lat, lng: a.p_lng, dernier_vu: a.p_vu_le, vu_le: a.p_vu_le, pseudo: a.p_pseudo,
    expire_le: new Date(Date.parse(a.p_vu_le) + 3 * 3600e3).toISOString(),
    confirmations: 0, mien: true, mon_avis: null, enAttente: true
  }));
  return [...zones.values(), ...locales].filter((z) => Date.parse(z.expire_le) > t);
}

// ---------- Affichage ----------
function dessiner() {
  $('etat').textContent = !configure ? 'Serveur non configuré'
    : attente.length ? `${attente.length} en attente de réseau`
    : !majOk ? 'Connexion…'
    : Date.now() - majOk > 180000 ? `Hors ligne depuis ${heure(majOk)}` : `À jour à ${heure(majOk)}`;
  if (ecran === 'dimanche') return;

  const liste = actives().map((z) => ({ ...z, d: auBord(z) }))
    .sort((a, b) => a.d === null ? Date.parse(b.dernier_vu) - Date.parse(a.dernier_vu) : a.d - b.d);
  coucheZones.clearLayers();
  for (const z of liste) {
    const vieux = Date.now() - Date.parse(z.dernier_vu) > 3600e3;
    L.circle([z.lat, z.lng], {
      radius: TYPES[z.type].rayon, color: '#a63304', weight: 3, dashArray: vieux ? '6 6' : null,
      fillColor: '#c23f08', fillOpacity: vieux ? 0.3 : 0.55
    }).on('click', () => ouvrir(z.id)).addTo(coucheZones);
  }

  const proches = liste.filter((z) => z.d === null ? carte.getBounds().contains([z.lat, z.lng]) : z.d < 10000);
  const ou = position ? 'à moins de 10\u00a0km' : 'sur cette carte';
  $('titre').textContent = !majOk && !liste.length ? (configure ? 'Recherche des signalements…' : 'Serveur non configuré')
    : proches.length === 0 ? `Aucun signalement ${ou}`
    : proches.length === 1 ? `1 chasse signalée ${ou}` : `${proches.length} chasses signalées ${ou}`;
  $('liste').replaceChildren(...proches.slice(0, 10).map((z) => {
    const b = document.createElement('button');
    const g = document.createElement('span');
    const p = document.createElement('small');
    const d = document.createElement('span');
    g.textContent = TYPES[z.type].nom;
    p.textContent = `${signe(z)}, ${avis(z).toLowerCase()}`;
    d.textContent = distance(z);
    g.append(p); b.append(g, d);
    b.onclick = () => { ouvrir(z.id); carte.setView([z.lat, z.lng], Math.max(carte.getZoom(), 14)); suivre = false; };
    return b;
  }));

  if (ecran === 'zone') {
    const z = liste.find((x) => x.id === choisie);
    if (!z) { montrer('accueil'); return; }
    const proche = z.d !== null && z.d < AVIS_M;
    const sansAvis = z.mon_avis === null || z.mon_avis === undefined;
    $('zone-titre').textContent = TYPES[z.type].nom;
    $('zone-distance').textContent = distance(z);
    $('zone-detail').textContent = `Signalé à ${signe(z)}. ${avis(z)}${z.confirmations ? `, vu la dernière fois à ${heure(z.dernier_vu)}` : ''}. Disparaît à ${heure(z.expire_le)} sans nouvelle confirmation.`;
    $('zone-avis').hidden = z.mien || !proche;
    $('annuler-zone').hidden = !z.mien;
    $('zone-info').textContent = z.mien ? '' : !proche ? 'Tu pourras donner ton avis à moins de 1 km de la zone.'
      : sansAvis ? 'La zone est retirée après deux avis « Plus rien ».'
      : z.mon_avis ? 'Tu as répondu « Toujours là ».' : 'Tu as répondu « Plus rien ».';
  }
}
function ouvrir(id) { choisie = id; montrer('zone'); }

function dessinerMoi() {
  coucheMoi.clearLayers();
  if (!position) return;
  const p = [position.lat, position.lng];
  L.circle(p, { radius: position.precision, stroke: false, fillColor: '#1b5fc1', fillOpacity: 0.12, interactive: false }).addTo(coucheMoi);
  L.circleMarker(p, { radius: 9, color: '#fff', weight: 3, fillColor: '#1b5fc1', fillOpacity: 1, interactive: false }).addTo(coucheMoi);
}

// ---------- Chargement ----------
const carre = (lat, lng, km) => {
  const a = km / 111, b = a / Math.cos(lat * Math.PI / 180);
  return { p_sud: lat - a, p_nord: lat + a, p_ouest: lng - b, p_est: lng + b };
};
let chargement = null;
function charger() {
  if (!configure) { dessiner(); return Promise.resolve(); }
  chargement ??= (async () => {
    dernierChargement = Date.now();
    try {
      await viderAttente();
      const b = carte.getBounds();
      const demandes = [];
      if (!document.hidden || !position) demandes.push({ p_sud: b.getSouth(), p_ouest: b.getWest(), p_nord: b.getNorth(), p_est: b.getEast() });
      // Centre arrondi : le serveur ne reçoit pas la position exacte.
      if (position) demandes.push(carre(Math.round(position.lat * 50) / 50, Math.round(position.lng * 50) / 50, 14));
      const recus = await Promise.all(demandes.map((d) => rpc('lister', { ...d, p_jeton: jeton })));
      zones = new Map(recus.flat().filter((z) => TYPES[z.type]).map((z) => [z.id, z]));
      majOk = Date.now();
    } catch { /* hors ligne : on garde les zones connues jusqu'à leur expiration */ }
  })().finally(() => { chargement = null; dessiner(); verifierParcours(); verifierAlerte(); });
  return chargement;
}

async function viderAttente() {
  for (const a of [...attente]) {
    if (Date.now() - Date.parse(a.p_vu_le) < 3 * 3600e3) {
      try { await rpc('signaler', a); } catch (e) {
        if (!(e instanceof Refus)) throw e;
        dire(e.message);
      }
    }
    attente = attente.filter((x) => x.p_id !== a.p_id);
    memoire.ecrire('attente', attente);
  }
}

// ---------- Actions ----------
async function signaler(type) {
  if (!position || Date.now() - position.le > POSITION_MAX) return dire('Position GPS introuvable pour le moment. Réessaie dans quelques secondes.');
  if (position.precision > PRECISION_M) return dire('Position GPS trop imprécise. Attends quelques secondes à découvert.');
  const arrondi = (v) => Number((Math.round(v / 0.002) * 0.002).toFixed(3));
  dernierEnvoi = crypto.randomUUID();
  const id = dernierEnvoi;
  attente.push({ p_id: id, p_type: type, p_lat: arrondi(position.lat), p_lng: arrondi(position.lng), p_vu_le: new Date().toISOString(), p_jeton: jeton, p_pseudo: $('pseudo').value.trim() || null });
  memoire.ecrire('attente', attente);
  moi.signalements[id] = { c: 0, p: 0 }; garderMoi();
  $('envoye-titre').textContent = 'Envoi en cours…';
  $('envoye-texte').textContent = TYPES[type].nom;
  montrer('envoye');
  if (chargement) await chargement;
  await charger();
  if (dernierEnvoi !== id || ecran !== 'envoye') return;
  if (attente.some((a) => a.p_id === id)) {
    $('envoye-titre').textContent = 'Enregistré, pas encore envoyé';
    $('envoye-texte').textContent = "Pas de réseau ici. L'envoi se fera dès que possible, tant que l'appli est ouverte ou en sortie.";
  } else if (zones.has(id)) {
    $('envoye-titre').textContent = "C'est signalé, merci";
    $('envoye-texte').textContent = `${TYPES[type].nom}. Les prochains qui passent pourront confirmer.`;
  } else {
    montrer('accueil');
  }
}
async function annuler(id) {
  try {
    if (chargement) await chargement;
    // Il a pu partir sans que la réponse nous revienne : on prévient toujours le serveur.
    await rpc('annuler', { p_id: id, p_jeton: jeton });
    attente = attente.filter((a) => a.p_id !== id);
    memoire.ecrire('attente', attente);
    zones.delete(id);
    delete moi.signalements[id]; garderMoi();
    montrer('accueil');
    dire('Signalement annulé.');
  } catch (e) { dire(e instanceof Refus ? e.message : "Pas de réseau : l'annulation n'est pas partie. Réessaie."); }
}
async function voter(present) {
  const id = choisie;
  $('present').disabled = $('absent').disabled = true;
  try {
    await rpc('voter', { p_id: id, p_present: present, p_jeton: jeton });
    moi.avis[id] = 1; garderMoi();
    dire(present ? 'Merci, la zone est prolongée.' : "Merci, c'est noté.");
    if (chargement) await chargement;
    await charger();
  } catch (e) { dire(e instanceof Refus ? e.message : 'Pas de réseau. Réessaie dans un moment.'); }
  $('present').disabled = $('absent').disabled = false;
}

// ---------- Alerte ----------
function verifierAlerte() {
  if (!position) return;
  const z = actives().filter((x) => !x.mien && !alertees.has(x.id) && auBord(x) < ALERTE_M).sort((a, b) => auBord(a) - auBord(b))[0];
  if (!z) return;
  alertees.add(z.id);
  rpc('prevenu', { p_id: z.id, p_jeton: jeton }).catch(() => {});
  if (trace) trace.alertes++;
  const titre = auBord(z) === 0 ? 'Tu es dans une zone de chasse signalée' : `Chasse signalée à ${distance(z)}`;
  const texte = `${TYPES[z.type].nom}, signalé à ${signe(z)}. ${avis(z)}.`;
  choisie = z.id;
  $('alerte-titre').textContent = titre;
  $('alerte-texte').textContent = texte;
  montrer('alerte');
  if (natif) {
    Notifs.schedule({ notifications: [{ id: Math.floor(Math.random() * 2e9), title: titre, body: texte, channelId: 'alertes' }] }).catch(() => {});
  } else { navigator.vibrate?.([400, 200, 400]); biper(); }
}

// ---------- Version web (iPhone) : écran allumé et bip ----------
let son = null, ecranAllume = null;
async function garderEcran(oui) {
  if (oui) {
    try { ecranAllume = await navigator.wakeLock.request('screen'); } catch { ecranAllume = null; }
  } else { ecranAllume?.release().catch(() => {}); ecranAllume = null; }
  return Boolean(ecranAllume);
}
function biper() {
  if (!son) return;
  son.resume().catch(() => {});
  for (const t of [0, 0.35, 0.7]) {
    const o = son.createOscillator(), g = son.createGain();
    o.frequency.value = 880; g.gain.value = 0.4;
    o.connect(g).connect(son.destination);
    o.start(son.currentTime + t); o.stop(son.currentTime + t + 0.2);
  }
}

// ---------- Position ----------
function recuePosition(lat, lng, precision, le) {
  const premiere = !position;
  if (trace) avancer(lat, lng, precision, le);
  position = { lat, lng, precision, le };
  dessinerMoi();
  if (premiere) carte.setView([lat, lng], 14);
  else if (suivre && !document.hidden) carte.panTo([lat, lng]);
  dessiner();
  suivreParcours();
  verifierAlerte();
  // En arrière-plan, c'est le GPS qui cadence le chargement : les minuteries y sont ralenties.
  if (premiere || Date.now() - dernierChargement > 45000) charger();
}
let tour = 0;
async function suivreGPS(arrierePlan) {
  const moi = ++tour;
  if (!natif) {
    if (veilleur !== null) navigator.geolocation.clearWatch(veilleur);
    veilleur = navigator.geolocation.watchPosition(
      (p) => recuePosition(p.coords.latitude, p.coords.longitude, p.coords.accuracy, p.timestamp),
      (e) => { if (e.code === 1) dire('Autorise la position pour recevoir les alertes.'); }, { enableHighAccuracy: true });
    return;
  }
  const options = { requestPermissions: true, stale: false, distanceFilter: arrierePlan ? 20 : 10 };
  if (arrierePlan) Object.assign(options, { backgroundTitle: 'Sortie en cours', backgroundMessage: 'Promenons-nous surveille les chasses signalées autour de toi.' });
  const ancien = veilleur;
  const nouveau = await GPS.addWatcher(options, (p, erreur) => {
    if (moi !== tour) return;
    if (erreur) {
      if (erreur.code === 'NOT_AUTHORIZED') {
        if (enSortie) marquerSortie(false);
        dire("Position refusée. Autorise-la dans les réglages d'Android pour recevoir les alertes.");
      }
      return;
    }
    if (p) recuePosition(p.latitude, p.longitude, p.accuracy, p.time);
  });
  if (ancien) await GPS.removeWatcher({ id: ancien });
  veilleur = nouveau;
}
function marquerSortie(oui) {
  if (oui && !enSortie) trace = { debut: Date.now(), m: 0, alertes: 0, der: null };
  const finie = enSortie && !oui;
  enSortie = oui;
  $('sortie').setAttribute('aria-pressed', oui);
  $('sortie').textContent = oui ? 'Sortie en cours : arrêter' : 'Démarrer ma sortie';
  if (finie) terminerSortie(true);
}
async function basculerSortie() {
  const oui = !enSortie;
  $('sortie').disabled = true;
  if (oui && !natif) { // le son doit être activé pendant l'appui
    try { son ??= new (window.AudioContext || window.webkitAudioContext)(); son.resume(); } catch { son = null; }
  }
  try {
    if (oui && natif) {
      const { display } = await Notifs.requestPermissions();
      if (display !== 'granted') {
        dire("Autorise les notifications : sans elles, pas d'alerte écran verrouillé.");
        return;
      }
    }
    await suivreGPS(oui);
    marquerSortie(oui);
    const allume = natif ? true : await garderEcran(oui);
    if (oui) {
      alertees.clear();
      dire(natif ? 'Tu peux verrouiller ton téléphone, les alertes restent actives.'
        : allume ? "L'écran reste allumé. Ne verrouille pas ton téléphone, sinon les alertes s'arrêtent."
        : "Garde l'écran allumé : téléphone verrouillé, les alertes s'arrêtent.");
    }
  } catch { dire("Impossible d'activer le GPS."); } finally { $('sortie').disabled = false; }
}

// ---------- Historique ----------
async function dimanches() {
  $('dimanche-titre').textContent = 'Chargement…';
  coucheZones.clearLayers();
  montrer('dimanche');
  const b = carte.getBounds();
  try {
    const r = await rpc('dimanches', { p_sud: b.getSouth(), p_ouest: b.getWest(), p_nord: b.getNorth(), p_est: b.getEast() });
    if (ecran !== 'dimanche') return;
    coucheZones.clearLayers();
    for (const s of r) {
      L.circle([s.lat, s.lng], { radius: 550, stroke: false, fillColor: '#962800', fillOpacity: 0.25 + Number(s.nb) * 0.07 })
        .bindTooltip(`${Number(s.nb)} sur 8`, { permanent: true, direction: 'center', className: 'etiquette' }).addTo(coucheZones);
    }
    $('dimanche-titre').textContent = r.length ? 'Secteurs signalés le dimanche' : 'Aucun dimanche signalé sur cette carte';
  } catch (e) {
    if (ecran === 'dimanche') $('dimanche-titre').textContent = e instanceof Refus ? e.message : 'Pas de réseau pour charger les dimanches';
  }
}

// ---------- Activité ----------
// Ces compteurs restent dans le téléphone : le serveur oublie qui a signalé au bout de 7 jours.
const moi = Object.assign({ sorties: 0, m: 0, calmes: 0, avis: {}, signalements: {}, vus: 0 }, memoire.lire('moi', {}));
const garderMoi = () => memoire.ecrire('moi', moi);
let trace = null; // sortie en cours : durée, mètres et nombre d'alertes, jamais le parcours

function avancer(lat, lng, precision, le) {
  if (precision > 40) return;
  const d = trace.der ? carte.distance([trace.der.lat, trace.der.lng], [lat, lng]) : 0;
  if (trace.der && d < 15) return;
  const s = trace.der ? (le - trace.der.le) / 1000 : 0;
  if (trace.der && s > 0 && d / s < 12) trace.m += d; // au-delà de 43 km/h, saut de GPS ou voiture
  trace.der = { lat, lng, le };
  memoire.ecrire('trace', { debut: trace.debut, fin: Date.now(), m: trace.m, alertes: trace.alertes });
}
const km = (m) => (m / 1000).toFixed(1).replace('.', ',');
function terminerSortie(montrerBilan) {
  const t = trace;
  trace = null;
  memoire.ecrire('trace', null);
  if (!t || t.m < 300) return; // appui par erreur ou essai à la maison
  const minutes = Math.max(1, Math.round(((t.fin ?? Date.now()) - t.debut) / 60000));
  moi.sorties++; moi.m += t.m;
  if (!t.alertes) moi.calmes++;
  garderMoi();
  if (!montrerBilan) return;
  $('bilan-titre').textContent = t.alertes ? 'Sortie terminée' : 'Belle sortie, sans alerte';
  $('bilan-texte').textContent = `${km(t.m)}\u00a0km en ${minutes < 60 ? `${minutes}\u00a0min` : `${Math.floor(minutes / 60)}\u00a0h ${String(minutes % 60).padStart(2, '0')}`}.`
    + (t.alertes ? ` Tu as été prévenu de ${t.alertes > 1 ? `${t.alertes} chasses` : '1 chasse'}.` : '')
    + " Tu as vu un panneau ou entendu des tirs ? Signale-le, ça servira aux suivants.";
  montrer('bilan');
}

const NIVEAUX = [[0, 'Promeneur'], [1, 'Éclaireur'], [5, 'Vigie'], [15, 'Gardien des sentiers'], [40, 'Grand chêne']];
const compter = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;
function dessinerMoiActivite() {
  const s = Object.values(moi.signalements);
  const prevenus = s.reduce((a, x) => a + x.p, 0);
  const aides = s.filter((x) => x.c > 0).length + Object.keys(moi.avis).length;
  $('act-titre').textContent = prevenus ? `${compter(prevenus, 'personne prévenue', 'personnes prévenues')} grâce à toi`
    : s.length ? 'Merci, tu veilles sur les suivants' : 'Ton premier signalement peut aider quelqu\'un';
  $('act-texte').textContent = prevenus === 1 ? 'Elle a reçu une alerte avant d\'arriver sur une zone que tu as signalée.'
    : prevenus ? 'Elles ont reçu une alerte avant d\'arriver sur une zone que tu as signalée.'
    : s.length ? 'Tu verras ici combien de personnes tes signalements ont prévenues.'
    : 'Un panneau de battue, des coups de feu ? Deux appuis, et les suivants sont prévenus.';
  $('act-sorties').textContent = moi.sorties;
  $('act-sorties-nom').textContent = moi.sorties > 1 ? 'sorties' : 'sortie';
  $('act-km').textContent = moi.m < 100000 ? km(moi.m) : Math.round(moi.m / 1000);
  $('act-calmes').textContent = moi.calmes;
  const i = NIVEAUX.findLastIndex(([n]) => aides >= n);
  const suivant = NIVEAUX[i + 1];
  $('act-niveau').textContent = NIVEAUX[i][1];
  $('act-prochain').textContent = suivant ? `Encore ${compter(suivant[0] - aides, 'coup de main', 'coups de main')} : ${suivant[1]}` : 'Dernier niveau atteint';
  $('act-jauge').style.width = `${suivant ? Math.max(4, 100 * (aides - NIVEAUX[i][0]) / (suivant[0] - NIVEAUX[i][0])) : 100}%`;
}
async function majMoi() {
  if (!configure || !Object.keys(moi.signalements).length) return;
  for (const r of await rpc('mes_signalements', { p_jeton: jeton })) {
    const x = moi.signalements[r.id] ??= { c: 0, p: 0 };
    x.c = Math.max(x.c, Number(r.confirmations)); x.p = Math.max(x.p, Number(r.prevenus));
  }
  const prevenus = Object.values(moi.signalements).reduce((a, x) => a + x.p, 0);
  const nouveaux = prevenus - moi.vus;
  moi.vus = prevenus; garderMoi();
  if (nouveaux > 0 && ecran !== 'activite') dire(`Bien joué : ${compter(nouveaux, 'personne prévenue', 'personnes prévenues')} grâce à toi.`);
}
async function activite() {
  dessinerMoiActivite();
  $('act-secteur').textContent = 'Chargement…';
  $('act-fil').replaceChildren();
  montrer('activite');
  $('p-activite').scrollTop = 0;
  const c = position ?? carte.getCenter();
  try {
    const [a] = await Promise.all([rpc('activite', carre(Math.round(c.lat * 50) / 50, Math.round(c.lng * 50) / 50, 25)), majMoi()]);
    if (ecran !== 'activite') return;
    dessinerMoiActivite();
    $('act-secteur').textContent = a.signalements
      ? `Ces 7 derniers jours, à environ 25 km : ${compter(a.signalements, 'signalement', 'signalements')}, ${compter(a.participants, 'participant', 'participants')}, ${compter(a.prevenus, 'personne prévenue', 'personnes prévenues')}.`
      : 'Personne n\'a encore signalé ici cette semaine. Tu peux être le premier.';
    $('act-fil').replaceChildren(...a.fil.filter((f) => TYPES[f.type]).map((f) => {
      const d = document.createElement('div'), g = document.createElement('span'), p = document.createElement('small'), e = document.createElement('span');
      const hier = new Date(f.vu_le).toDateString() !== new Date().toDateString();
      g.textContent = TYPES[f.type].nom;
      p.textContent = `${hier ? 'Hier à ' : ''}${heure(f.vu_le)} par ${f.pseudo || 'un anonyme'}${f.actif ? '' : ', terminé'}`;
      e.textContent = position ? distance(f) : '';
      g.append(p); d.append(g, e);
      return d;
    }));
  } catch { if (ecran === 'activite') $('act-secteur').textContent = 'Pas de réseau pour voir l\'activité autour de toi.'; }
}
async function inviter() {
  const url = ADRESSES_MAJ.find((a) => location.href.startsWith(a)) ?? ADRESSES_MAJ[0];
  const texte = 'Je cours et me promène avec Promenons-nous : on se prévient entre nous des chasses en cours. Rejoins-moi :';
  try {
    if (!natif && navigator.share) { await navigator.share({ text: texte, url }); return; }
    await navigator.clipboard.writeText(`${texte} ${url}`);
    dire('Invitation copiée. Colle-la dans un message à ton ami.');
  } catch (e) { if (e.name !== 'AbortError') dire(`Partage ce lien : ${url}`); }
}

// ---------- Mise à jour automatique (Android) ----------
// Les écrans viennent de la page web ; l'APK ne change que si la partie Android change.
const ADRESSES_MAJ = ['https://maxmonneret.github.io/lisiere/', 'https://maxmonneret.github.io/promenons-nous/'];
const NUMERO = /^1\.0\.(\d+)$/;
let majLe = 0, majEnCours = false;
async function chercherMaj() {
  if (!natif || enSortie || majEnCours || Date.now() - majLe < 600000) return;
  majEnCours = true;
  try {
    let infos = null, base = null;
    for (base of ADRESSES_MAJ) {
      const r = await CapacitorHttp.get({ url: `${base}maj/version.json?t=${Date.now()}`, connectTimeout: 10000, readTimeout: 10000 });
      const d = typeof r.data === 'string' && r.status === 200 ? JSON.parse(r.data) : r.data;
      if (r.status === 200 && NUMERO.test(d?.version)) { infos = d; break; }
    }
    if (!infos) return;
    majLe = Date.now();
    const actuel = await Maj.current();
    let version = actuel.bundle.version;
    if (!NUMERO.test(version)) version = (await (await fetch('version.json')).json()).version;
    const n = (v) => Number(NUMERO.exec(v)?.[1] ?? 0);
    if (n(infos.version) <= n(version)) return;
    const natifN = Number(actuel.native.split('.').pop());
    if (natifN < infos.natifMin) { dire('Une nouvelle version est à installer depuis la page de Promenons-nous.'); return; }
    const { bundles } = await Maj.list();
    const connu = bundles.find((b) => b.version === infos.version);
    if (connu?.status === 'error') return; // cette version a déjà planté ici
    const paquet = connu && connu.status !== 'downloading' ? connu
      : await Maj.download({ url: `${base}maj/${infos.version}.zip`, version: infos.version, checksum: infos.checksum });
    if (chargement) await chargement;
    // Jamais pendant une sortie ou un signalement : le changement recharge l'appli.
    if (enSortie || $('sortie').disabled || !['accueil', 'bienvenue', 'infos'].includes(ecran)) { majLe = 0; return; }
    await Maj.set({ id: paquet.id });
  } catch { /* hors ligne : on réessaiera à la prochaine ouverture */ } finally { majEnCours = false; }
}

// ---------- Branchements ----------
for (const [type, t] of Object.entries(TYPES)) {
  const b = document.createElement('button');
  b.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#a63304" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${t.icone}"/></svg>`;
  b.append(t.nom);
  b.onclick = () => signaler(type);
  $('types').append(b);
}
$('pseudo').value = memoire.lire('pseudo', '');
$('pseudo').oninput = () => memoire.ecrire('pseudo', $('pseudo').value.trim());
document.querySelectorAll('.retour').forEach((b) => { b.onclick = () => montrer('accueil'); });
$('signaler').onclick = () => montrer('types');
$('sortie').onclick = basculerSortie;
brancherParcours();
$('garmin-retour').onclick = ouvrirParcours;
$('garmin-note').textContent = natif
  ? "Pour sentir les alertes au poignet : dans Garmin Connect, active les notifications du téléphone pour Promenons-nous. Le détour s'affiche ici, la montre garde le tracé de départ."
  : "Sur iPhone, l'écran doit rester allumé pour recevoir les alertes. Le détour s'affiche ici, la montre garde le tracé de départ.";
$('infos').onclick = $('voir-donnees').onclick = () => montrer('infos');
$('o-direct').onclick = () => montrer('accueil');
$('o-dimanche').onclick = dimanches;
$('o-activite').onclick = activite;
$('bilan-activite').onclick = activite;
$('inviter').onclick = inviter;
$('present').onclick = () => voter(true);
$('absent').onclick = () => voter(false);
$('annuler-zone').onclick = () => annuler(choisie);
$('annuler-dernier').onclick = () => annuler(dernierEnvoi);
$('alerte-voir').onclick = () => {
  const z = actives().find((x) => x.id === choisie);
  if (z) { suivre = false; carte.setView([z.lat, z.lng], 14); }
  montrer('zone');
};
$('centrer').onclick = () => {
  suivre = true;
  if (position) carte.setView([position.lat, position.lng], Math.max(14, carte.getZoom()));
  else dire('Recherche de ta position…');
};
carte.on('dragstart', () => { suivre = false; });
let apresDeplacement;
carte.on('moveend', () => {
  const c = carte.getCenter();
  memoire.ecrire('vue', { lat: c.lat, lng: c.lng, z: carte.getZoom() });
  clearTimeout(apresDeplacement);
  apresDeplacement = setTimeout(() => { if (ecran === 'dimanche') dimanches(); else if (!document.hidden && !suivre) charger(); }, 600);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { charger(); chercherMaj(); if (enSortie && !natif) garderEcran(true); } });
window.addEventListener('online', charger);
setInterval(() => { if (!document.hidden) charger(); }, 30000);

if (natif) {
  Notifs.createChannel({ id: 'alertes', name: 'Chasses à proximité', importance: 5, vibration: true, visibility: 1 }).catch(() => {});
}
if (!memoire.lire('accueilVu', false)) { memoire.ecrire('accueilVu', true); montrer('bienvenue'); } else montrer('accueil');
trace = memoire.lire('trace', null); // appli fermée pendant une sortie : on la compte quand même
if (trace) terminerSortie(false);
charger().then(majMoi).catch(() => {});
suivreGPS(false).catch(() => dire('GPS indisponible.'));
fetch('version.json').then((r) => r.json()).then((v) => { $('version').textContent = `Version ${v.version}`; }).catch(() => {});
if (natif) Maj.notifyAppReady().then(chercherMaj, () => {});
