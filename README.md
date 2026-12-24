# TechElectrique IoT

Dashboard public pour le potentiomètre et la LED de l’ESP32. Les visiteurs n’ont
pas de compte. Le navigateur communique uniquement avec le backend en WebSocket ;
seul le backend se connecte à EMQX par MQTT TLS.

## Architecture et fichiers

- `frontend/` : site statique Cloudflare Pages, CSS et JavaScript.
- `frontend/config.js` : unique réglage de l’adresse WebSocket de production.
- `backend/server.js` : validation de configuration, connexion MQTT TLS et
  démarrage HTTP.
- `backend/app.js` : endpoint `/healthz`, WebSocket, autorisations, mesures et
  commandes LED.
- `backend/app.test.js` : tests automatisés avec un client MQTT simulé.
- `package.json` et `package-lock.json` : scripts, versions et dépendances.
- `.env.example` : exemple sans vrai secret.
- `.backups/` : sauvegarde locale, exclue de Git.

## 1. Prérequis et préparation EMQX

- Node.js 22.9 ou plus récent et npm.
- Un compte EMQX Cloud et un service backend Node.js toujours actif, compatible
  avec MQTT TLS sortant et WebSocket (par exemple Railway).

L’ancienne page HTML contenait un mot de passe MQTT en clair. Considérez-le comme
compromis : révoquez-le dans EMQX et créez un nouvel utilisateur et un nouveau
mot de passe. Ne réutilisez jamais l’ancien secret.

Accordez au nouvel utilisateur backend uniquement :

- le droit de s’abonner à `techelectrique/esp32/potentiometre` ;
- le droit de publier sur `techelectrique/esp32/led` ;
- aucun droit sur les autres topics.

Les topics et le format JSON de l’ESP32 restent inchangés. Le programme `.ino`
n’est pas requis dans ce projet et ne doit pas être modifié pour ce dashboard.

## 2. Installation et configuration locale

À la racine du projet :

```powershell
npm install
Copy-Item .env.example .env
```

Éditez `.env` et remplacez `MQTT_USERNAME` et `MQTT_PASSWORD` par les nouveaux
identifiants. Les secrets restent dans ce fichier local ou dans les variables
d’environnement de l’hébergeur ; `.env` est exclu de Git.

Valeurs importantes :

- `MQTT_HOST` : hôte EMQX fourni.
- `MQTT_PORT=8883` : connexion MQTT TLS.
- `PORT=3000` : port local ; Railway fournit sa propre valeur `PORT`.
- `ALLOWED_ORIGINS=http://localhost:3000` en local.
- `COMMAND_COOLDOWN_MS=1000` : délai global et par connexion entre commandes.
- `MAX_WEBSOCKET_CONNECTIONS=100` : nombre maximal de visiteurs simultanés.

Le frontend est servi localement par le backend en développement. Démarrez-le :

```powershell
npm run dev
```

Ouvrez `http://localhost:3000`. Pour un démarrage sans mode watch, `npm start`
charge également `.env` s’il existe. En production, les variables configurées
par la plateforme sont utilisées.

## 3. Tests

Exécutez :

```powershell
npm test
```

Les tests simulent le broker ; ils couvrent le démarrage HTTP, les données
valides/invalides, la diffusion à plusieurs visiteurs, la dernière mesure pour
les nouveaux visiteurs, les commandes ON/OFF, les refus, la temporisation globale,
les origines, le nombre de connexions, les trames trop grandes et la reconnexion.
Ils ne prouvent pas qu’un vrai compte EMQX ou l’ESP32 fonctionne.

## 4. Déploiement du backend sur Railway

1. Placez le projet dans un dépôt Git et vérifiez avant envoi que `.env` et
   `.backups/` n’y figurent pas.
2. Créez un service Railway lié au dépôt. Utilisez Node.js 22.9 minimum et la
   commande `npm start`. Choisissez un plan qui ne met pas le processus en veille.
3. Configurez les variables Railway suivantes :

   - `NODE_ENV=production`
   - `MQTT_HOST=v6f5f9b2.aka.eu-central-1.emqxsl.com`
   - `MQTT_PORT=8883`
   - `MQTT_USERNAME` : nouvel utilisateur limité aux deux topics ci-dessus
   - `MQTT_PASSWORD` : nouveau secret EMQX
   - `ALLOWED_ORIGINS` : origine Cloudflare Pages exacte, en HTTPS
   - `COMMAND_COOLDOWN_MS=1000`
   - `MAX_WEBSOCKET_CONNECTIONS=100`

   Railway fournit `PORT`. Le backend refuse de démarrer en production sans
   origine HTTPS exacte et valide.
4. Générez un domaine HTTPS pour le backend. Le WebSocket correspondant sera
   `wss://<domaine-backend>/ws`.
5. Vérifiez `https://<domaine-backend>/healthz` : `200` avec MQTT connecté,
   `503` si MQTT est indisponible.

Le backend ne bloque pas les visiteurs si EMQX est indisponible : il signale
l’état dégradé et le client MQTT retente la connexion.

## 5. Déploiement du frontend sur Cloudflare Pages

1. Créez un projet Pages lié au dépôt. Réglez le répertoire racine sur `frontend`,
   sans commande de build, avec `.` comme répertoire de sortie.
2. Une fois le domaine Pages connu, éditez uniquement `frontend/config.js` :

   ```js
   window.TECH_ELECTRIQUE_CONFIG = {
       webSocketUrl: "wss://<domaine-backend>/ws"
   };
   ```

   Cette adresse n’est pas un secret. N’ajoutez aucun identifiant MQTT au
   frontend.
3. Dans Railway, définissez `ALLOWED_ORIGINS` sur l’origine Pages exacte, par
   exemple `https://mon-projet.pages.dev` (sans chemin ni barre finale). Incluez
   aussi l’origine de tout domaine personnalisé utilisé, puis redéployez.
4. Redéployez Pages après modification de `config.js`.
5. Vérifiez les mesures, les commandes et `/healthz`.

Le frontend refuse une configuration WebSocket non sécurisée en HTTPS ou dont
le chemin n’est pas `/ws`. En local, il se connecte automatiquement au backend
sur le même hôte.

## 6. Protections et limites

- En production, l’origine `Origin` du handshake WebSocket doit correspondre
  exactement à `ALLOWED_ORIGINS`.
- Maximum par défaut : 100 connexions simultanées ; charge maximale WebSocket :
  1 024 octets.
- Les commandes suivent un format strict et seules `ON` et `OFF` sont acceptées.
- Une temporisation globale au processus **et** une temporisation par connexion
  limitent la fréquence des commandes.
- Les topics MQTT sont fixes dans le backend ; les visiteurs ne peuvent pas en
  choisir.
- Les erreurs renvoyées aux visiteurs ne contiennent pas les détails MQTT.
- Le backend confirme la transmission d’une commande, pas l’état réel de la LED :
  aucun topic de retour d’état n’a été fourni.

La limitation globale est en mémoire et s’applique à une instance du backend.
Si plusieurs instances sont activées, configurez-en une seule ou ajoutez un
limiteur partagé avant d’augmenter le nombre d’instances.

## 7. Dépannage et lien public

- **`Démarrage impossible`** : vérifiez les variables MQTT, leur orthographe et
  que le mot de passe vient du nouvel utilisateur.
- **`/healthz` renvoie 503** : examinez les journaux Railway, l’accès sortant au
  port 8883 et les autorisations EMQX sur le topic du potentiomètre.
- **Origine refusée** : comparez `ALLOWED_ORIGINS` à l’origine Pages exacte,
  sans `/` final ni chemin.
- **WebSocket indisponible** : vérifiez `frontend/config.js`, le domaine backend,
  le chemin `/ws` et le certificat HTTPS.
- **Mesures absentes** : vérifiez le topic, le format `{"raw":2048,"percent":50}`
  et l’état de publication de l’ESP32 dans EMQX.
- **LED non commandée** : vérifiez l’autorisation de publication du compte
  backend sur le topic LED. Le dashboard ne peut pas confirmer l’état physique.

Le lien à partager est l’URL Cloudflare Pages, par exemple
`https://mon-projet.pages.dev`. Aucun compte n’est demandé aux visiteurs ; toute
personne disposant du lien peut lire les mesures et commander la LED.
