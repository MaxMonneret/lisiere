# Lisière

Appli Android de test : promeneurs et joggeurs signalent les chasses en cours, et les suivants sont prévenus.

**[Télécharger l'APK](https://github.com/MaxMonneret/lisiere/releases/latest/download/lisiere.apk)** (Android 8 ou plus récent)

1. Ouvre le fichier téléchargé et autorise l'installation depuis ton navigateur si Android le demande.
2. Autorise la position et les notifications.
3. Appuie sur « Démarrer ma sortie » avant de partir : les alertes marchent alors écran verrouillé.

**Aucun signalement ne veut pas dire aucune chasse.** Reste visible, sur les sentiers, et respecte les panneaux. Urgences : 112.

## iPhone

Ouvre **https://maxmonneret.github.io/lisiere/** dans Safari, puis Partager > Sur l'écran d'accueil. Les alertes ne marchent que si l'écran reste allumé.

## Données

Un signalement contient son type, l'heure, une position arrondie à environ 200 m et un numéro aléatoire propre au téléphone. Ce numéro est effacé au bout de 7 jours et le signalement au bout d'un an, lors du premier signalement reçu après ce délai. Aucun nom, e-mail ou trajet n'est enregistré.

## Développement

- `www/` : l'appli. `android/` : le projet Android (Capacitor). `supabase/schema.sql` : la base.
- Chaque envoi sur `main` fabrique un APK et le publie dans les Releases.
- Pour que les mises à jour s'installent par-dessus l'ancienne version, les secrets `CLE_BASE64` et `CLE_MOT_DE_PASSE` doivent contenir la clé de signature.
- Fond de carte : IGN Géoplateforme. Carte : Leaflet (BSD-2). Police : Overpass (OFL).
