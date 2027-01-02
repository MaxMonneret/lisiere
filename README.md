# Promenons-nous

Appli Android de test : promeneurs et joggeurs signalent les chasses en cours, et les suivants sont prévenus.

**[Installer Promenons-nous (Android et iPhone)](https://maxmonneret.github.io/lisiere/)**

Sur Android :

1. Ouvre le fichier téléchargé et autorise l'installation depuis ton navigateur si Android le demande.
2. Autorise la position et les notifications.
3. Appuie sur « Démarrer ma sortie » avant de partir : les alertes marchent alors écran verrouillé.

**Aucun signalement ne veut pas dire aucune chasse.** Reste visible, sur les sentiers, et respecte les panneaux. Urgences : 112.

## iPhone

Ouvre **https://maxmonneret.github.io/lisiere/app/** dans Safari, puis Partager > Sur l'écran d'accueil. Les alertes ne marchent que si l'écran reste allumé.

## Données

Un signalement contient son type, l'heure, une position arrondie à environ 200 m, un pseudo facultatif (visible par tous) et un numéro aléatoire propre au téléphone (jamais affiché). Le pseudo et le numéro sont effacés après 7 jours, et le signalement après un an, lors du premier signalement reçu après ces délais. Aucun e-mail ni trajet n'est enregistré.

## Parcours

L'appli propose des boucles qui évitent les zones signalées, calcule un détour si une chasse apparaît pendant la sortie et exporte en GPX vers Garmin Connect. Le calcul passe par le serveur public Valhalla de FOSSGIS (usage raisonnable, 1 demande par seconde et par personne) : au-delà d'un test, prévoir un autre serveur.

## Développement

- `www/` : l'appli. `android/` : le projet Android (Capacitor). `supabase/schema.sql` : la base.
- `site/` : la page d'installation. `./publier-web.sh` met en ligne la page et la version iPhone.
- Les changements de `www/` arrivent seuls sur les téléphones, à l'ouverture de l'appli, après `./publier-web.sh`.
- Un envoi sur `main` qui touche la partie Android fabrique un APK et le publie dans les Releases.
- Pour que les mises à jour s'installent par-dessus l'ancienne version, les secrets `CLE_BASE64` et `CLE_MOT_DE_PASSE` doivent contenir la clé de signature.
- Fond de carte : IGN Géoplateforme. Carte : Leaflet (BSD-2). Police : Overpass (OFL).
