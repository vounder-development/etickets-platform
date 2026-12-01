# EPS · Event Platform Systems

[Specificația tehnică](docs/eps-technical-blueprint.md) și [artboard-urile frontend](docs/frontend/README.md) definesc produsul. Exportul web folosește direcția „Noapte electrică”, selectată la deschiderea canvasului.

## Local

Sunt necesare Node.js 24 și pnpm din `packageManager`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Deschide [EPS local](http://localhost:3000/) și [inboxul de test](http://localhost:3000/__local/inbox/). Catalogul este preîncărcat cu evenimentele din documentație. Checkout-ul oferă confirmare, confirmare întârziată și refuz în simulator. Recuperarea comenzii, verificarea adresei și invitațiile folosesc linkurile din inbox. Serverul ascultă pe loopback, iar starea locală se pierde la restart.

Pentru testarea operațiilor de organizator și a scanării la poartă, pornește serverul local cu `EPS_LOCAL_OPERATOR_EMAIL` și autentifică adresa respectivă prin inbox. Contractele sunt în [OpenAPI](packages/contracts/openapi.json), iar schemele evenimentelor în [events](packages/contracts/events/). După o schimbare a DTO-urilor rulează `pnpm contracts:generate`.

```sh
pnpm check
pnpm build:web
pnpm build:api
make infra-check
```

Cu o instanță DynamoDB Local pe loopback, poți rula și contractul adaptorului de catalog pe baza de date:

```sh
EPS_DYNAMODB_TEST_ENDPOINT=http://127.0.0.1:8000 pnpm test
```

### Demo de cumpărare pe programul oficial

```sh
make purchase-demo
```

Demo-ul intern rulează pe loopback și folosește interfața obișnuită EPS. La finalul checkoutului, simulatorul confirmă comanda și emite biletele direct. Categoriile cu ofertă publicată pornesc cu 1.000 de bilete la tarifele din `catalog/prototype-prices.json`. Concertele fără ofertă publicată sunt disponibile în program. Comenzile, stocul și biletele se păstrează în memoria procesului și se resetează la restart. Proxy-ul local pentru stagingul AWS folosește portul 3001 separat. [Deschide catalogul demo](http://localhost:3002/evenimente/).

### Simularea cozii

Rulează `make queue-demo` și deschide [simularea](http://localhost:3003/__local/queue/). Alege între 1 și 100 de vizitatori sintetici și câți primesc acces la fiecare cinci secunde. Simularea deschide coada EPS, actualizează poziția și continuă automat spre checkoutul local. O rundă nouă resetează simulatorul de pe portul 3003.

Pentru a testa pauza și reluarea, pornește `EPS_LOCAL_OPERATOR_EMAIL=sales@example.test make queue-demo`. După pornirea rundei, deschide [panoul de admitere](http://localhost:3003/operator/admission/) într-un tab separat și autentifică adresa prin inboxul local. Pauza păstrează locul vizitatorilor. Cei deja admiși își pot folosi permisul și rezervarea.

Verificările cozii respectă intervalul de la EPS și `Retry-After` la reîncercare. Cu Web Locks disponibil, un singur tab vizibil verifică starea pentru fiecare eveniment. Când acesta trece în fundal, un alt tab vizibil poate prelua verificarea pentru aceeași sesiune.

## Deploy

Deploy-ul are loc local, dintr-un checkout curat al commitului publicat pe `main`. Verificările de mai sus se rulează local.

```sh
aws sso login --profile vounder-prod
make bootstrap
make plan
make deploy
```

`make bootstrap` creează backendul Terraform cu versionare S3 și criptare KMS, apoi îi migrează starea. `make deploy` verifică SSO, construiește frontendul și pachetul Lambda, aplică planul și verifică accesul HTTPS și refuzul accesului direct la origini.

CloudFront folosește hostname-ul său implicit în acest increment. Checkoutul prototipului este activ implicit după publicarea catalogului dedicat. Funcția Lambda folosește tabele DynamoDB separate pentru oferte, stoc, comenzi și sesiuni de vizitator. Confirmarea internă a plății, transferul stocului și emiterea biletelor sunt atomice. Paginile și sesiunile Cognito folosesc în continuare serviciul de conturi.

La configurarea inițială, creează infrastructura cu programul informativ încă activ, publică catalogul de cumpărare, apoi activează checkoutul.

```sh
EPS_PROTOTYPE_CHECKOUT=0 make deploy
make publish-prototype-catalog
make deploy
```

`EPS_PROTOTYPE_CHECKOUT=0 make deploy` revine la programul informativ pe același domeniu. Checkoutul prototipului folosește tarifele RON publicate de organizator sau vânzătorul autorizat, sesiuni de vizitator și bilete generate fără procesator extern de plată. Comenzile sunt accesibile din sesiunea în care s-au creat.

Pentru o actualizare a tarifelor, verifică sursele și actualizează `catalog/prototype-prices.json`. `make prototype-catalog-plan` afișează schimbările. `make publish-prototype-catalog` aplică o nouă versiune de ofertă și păstrează stocul. Publicarea așteaptă încheierea rezervărilor active, iar comenzile confirmate păstrează prețul inițial.

## Program oficial în catalog

Datele Nibiru și Beach, Please! din 2027 sunt în `catalog/`. Paginile EPS afișează datele, imaginile, programul confirmat și pickupul audio. Sheii propune festivaluri viitoare din program pe baza genurilor publicate. Sursele de import sunt păstrate în datele interne. Imaginile din `catalog/assets/` sunt publicate prin `make deploy` înaintea actualizării datelor. Încărcarea de date folosește tranzacțiile adaptorului DynamoDB.

Fragmentele din pickup sunt configurate în `catalog/youtube-previews.json` după numele artistului. Câmpurile `title` și `videoId` identifică o piesă oficială cu încorporarea activată. Câmpul opțional `startSeconds` stabilește punctul de pornire pentru cele 30 de secunde. Registrul este publicat cu `make deploy`.

Tipurile de bilete anunțate pentru evenimentele din program se gestionează în `catalog/ticket-options.json`. Evenimentele cu aceleași categorii pot împărți opțiunile. Paginile de eveniment afișează denumirile și descrierile, iar registrul păstrează sursele. Actualizările se publică prin `make deploy`.

```sh
make catalog-plan CATALOG_FILE=catalog/nibiru-2027.json
make publish-catalog CATALOG_FILE=catalog/nibiru-2027.json
```

`catalog-plan` verifică manifestul și identitatea evenimentelor. `publish-catalog` folosește sesiunea SSO `vounder-prod`. Încărcarea primei imagini pentru o intrare deja publicată creează o revizie de catalog și păstrează versiunea anterioară.

### Oferte EPS și stoc

Pentru categoriile din registrul programului, `make ticket-stock-plan` verifică alocările EPS, iar `make publish-ticket-stock` publică 1.000 de bilete planificate pentru fiecare categorie în producție. Configurarea salvează revizia de catalog, inventarul și auditul în aceeași tranzacție. În secțiunea „Bilete”, numărul reprezintă alocarea EPS și apare alături de starea vânzării. Configurarea unui preț și deschiderea vânzării sunt operații de sine stătătoare.

Pentru un manifest de oferte EPS, adaugă la datele evenimentului `tenantId`, motivul auditabil în `reason` și ofertele cu `capacity`, conform schemei de draft din OpenAPI. Publicarea salvează oferta și inițializează stocul aceleiași versiuni într-o singură tranzacție.

```sh
make catalog-plan CATALOG_KIND=priced CATALOG_FILE=path.json
make publish-catalog CATALOG_KIND=priced CATALOG_FILE=path.json
```

Catalogul afișează disponibilitatea citită pentru versiunea publicată. Dacă stocul lipsește sau este indisponibil, disponibilitatea publică este zero. Deschiderea vânzărilor necesită integrarea admiterii și checkoutului de producție.

## Contul cumpărătorului

În producție, `/cont/` deschide autentificarea, înregistrarea și recuperarea parolei în Amazon Cognito Managed Login. Cognito verifică adresa prin e-mail, iar EPS păstrează sesiunea și identificatorul contului în DynamoDB. Comenzile emise și biletele din checkoutul public apar automat pentru adresa verificată care corespunde e-mailului comenzii. După primul deploy al acestei funcționalități, `make backfill-prototype-purchases` indexează comenzile de test deja emise care mai sunt păstrate.

În profilul local, autentificarea și recuperarea comenzii folosesc în continuare simulatorul. E-mailurile de verificare Cognito din producție folosesc expeditorul implicit al serviciului.

În catalogul public, pagina „Găsește comanda” oferă recuperarea prin referință și e-mail. Dintr-o comandă emisă, cumpărătorul poate trimite sau revoca invitația unui participant. Mesajele de confirmare, recuperare și invitație sunt trimise de SES din `bilete@vounder.dev`. Linkurile se folosesc o singură dată. Participantul deschide doar biletul repartizat, iar dacă acceptă din contul cu adresa verificată corespunzătoare, biletul apare în „Biletele mele”.

Confirmarea descrie următorul pas cerut de eveniment. Când biletul revendicat devine gata de acces, participantul primește un e-mail cu un link către propriul bilet.

## Validarea biletelor la poartă

Deschide [pagina operatorului](https://d31g13qz20nyzc.cloudfront.net/operator/) pe telefon, autentifică-te, alege evenimentul și pornește camera. Operatorii găsesc legătura „Scanează bilete” și în cont.

Conturile Cognito verificate primesc acces prin variabila Terraform `gate_operator_events`. Păstrează asignările într-un fișier local `infra/environments/prod/gate.auto.tfvars`, cu ID-ul contului afișat pe pagina operatorului înainte de activare sau în `GET /v1/me`. Atribuie ID-urile evenimentelor sau `["*"]` pentru acces la toate și rulează `make deploy`.

```hcl
gate_operator_events = {
  "id-cont-operator" = ["id-eveniment"]
}
```

Integrarea scannerului apelează `POST /v1/admin/events/{eventId}/scans` same-origin, cu sesiunea operatorului, CSRF de la `GET /v1/checkout/session`, `Idempotency-Key` și corpul `{credential, scanId}`. O singură scanare admite biletul. Reîncercarea trimite același `scanId` și aceeași cheie, iar o scanare nouă vede starea deja înregistrată. Pagina biletului deschis se actualizează la „Intrat”, cu ora scanării.

După primul deploy al funcției, `make backfill-ticket-credentials` înregistrează codurile deja emise. Codurile emise sau regenerate după deploy sunt indexate în tranzacția biletului.

## Squad

`/squad/` folosește contul EPS. Organizatorul creează un grup, alege un eveniment pentru el și partajează un link de invitație valabil șapte zile. Din fila „Bilete” deschide vânzarea evenimentului sau trimite membrilor bilete cumpărate și eligibile din cont. Revendicarea folosește invitațiile EPS existente.

Voturile generează un timeline care maximizează suma voturilor fără suprapuneri. Până la publicarea programului, organizatorul grupului poate introduce ore provizorii pentru lineup. EPS estimează durata la cel mult 45 de minute, o reduce dacă începe mai devreme următorul set pe aceeași scenă și folosește un interval de zece minute între scene.

Fila „Grup” afișează punctul de întâlnire și permite descărcarea alarmei pentru calendar. Afișează și estimările de coadă publicate din pagina operatorului, ordonate după numărul de minute. Estimările dispar după zece minute. Membrii care aleg să partajeze un reper pe hartă îl salvează odată cu întâlnirea.

Fila „Cheltuieli” calculează în lei decontul pentru sumele introduse manual. Soldul brățării, alimentarea și transferurile se conectează odată cu integrarea furnizorului cashless.

`make squad-demo` pornește [Pulse în Parc](http://localhost:3004/__local/squad-demo/), un festival fictiv cu șase seturi, două scene, trei categorii de bilete, un grup cu trei membri și cozi preîncărcate. Alege un participant de test ca să intri în Squad. Din cont poți deschide brățara demo, simula o alimentare, muta lei din fondul comun și înregistra o plată care apare în split. Datele se păstrează în procesul de pe portul 3004 până îl repornești.

## Rezervări și comenzi de test în staging

Mediul AWS de integrare are stare Terraform și tabele separate. Funcția de staging se invocă prin IAM. Proxy-ul de pe `localhost` servește același frontend și folosește sesiunea SSO `vounder-prod`, fără credențiale AWS în browser.

```sh
make deploy-staging
make staging-seed
make staging-serve
```

În [catalogul local de staging](http://localhost:3001/evenimente/) apar două evenimente sintetice. Unul admite imediat. Celălalt admite în ordinea înscrierii, în limita unui permis pe minut. Checkoutul de vizitator permite schimbarea selecției și salvarea unei comenzi de test. AWS salvează comanda, încercarea de plată și legătura cu rezervarea în aceeași tranzacție. Folosește nume și adrese de e-mail de test. Sesiunea care a creat comanda poate redeschide confirmarea. După cele două minute ale rezervării, comanda expiră, iar workerul eliberează stocul.

`ORDER_PREVIEW` este modul implicit. Afișează confirmarea comenzii cu prețul de test și referința, fără plată sau emitere. Pentru staging limitat la rezervări, folosește `make deploy-staging STAGING_PAYMENT_MODE=HOLD_ONLY`.

Pentru NETOPIA Sandbox, Terraform creează secretul `eps/staging/netopia-sandbox` și configurează accesul funcției Lambda la cheia publică IPN din `/inbotosani/prod/payments/netopia/sandbox/ipn-public-key`. După prima creare a infrastructurii, `make netopia-sandbox-secret` acceptă prin stdin un obiect JSON cu `apiKey` și `posSignature`. Valorile sunt trimise direct în Secrets Manager. Rulează `make deploy-staging STAGING_PAYMENT_MODE=NETOPIA_SANDBOX`, apoi `make staging-serve` pentru checkoutul Sandbox. Plățile de test folosesc pagina găzduită de NETOPIA. API Gateway expune doar notificarea semnată și revenirea în browser, iar accesul la comenzi și bilete folosește în continuare sesiunea privată de staging.

Sandbox păstrează rezervarea cel mult zece minute și emite bilete numai după captură verificată. O captură după expirare înregistrează o intenție de rambursare pentru verificare. O inițiere cu rezultat incert așteaptă reconcilierea fără retransmitere automată.

## Plăți Sandbox în catalogul public

`make deploy` activează NETOPIA Sandbox pentru checkoutul public. Formularul folosește tariful afișat și deschide pagina găzduită de NETOPIA pentru cardurile de test. Cumpărătorul revine în EPS, unde vede starea plății și poate deschide biletele cu QR și PDF în sesiunea în care a cumpărat.

Terraform păstrează notificarea semnată și revenirea în browser pe un API Gateway dedicat. Funcția de prototip citește secretul Sandbox existent și scrie exclusiv în tabelele prototipului. Notificările validate apar în grupul CloudWatch `/aws/lambda/eps-prod-prototype` ca `netopia.sandbox.ipn.accepted`, cu identificatorul încercării și starea plății.

Un refuz confirmat afișează „Încearcă din nou” cât timp rezervarea este activă. Noua încercare păstrează comanda, selecția, datele cumpărătorului și termenul rezervării. Repetarea cererii pentru aceeași încercare refuzată deschide starea încercării curente. Dacă apare o captură întârziată pentru o încercare înlocuită, EPS înregistrează o intenție separată de rambursare pentru verificare.

Workerul de reconciliere consultă starea încercărilor indexate. Când plata este capturată, workerul de emitere consumă sarcina salvată odată cu alocarea stocului. În verificare și emitere, clientul poate redeschide comanda și aștepta actualizarea. Pentru credite Sandbox și verificarea workerilor consultă [runbook-ul de plăți](infra/RUNBOOK.md#workeri-pentru-plăți-și-bilete).

## Portal organizator

În `/organizer/`, un cont verificat, asociat unui organizator, poate salva și publica ciorne, actualiza prețurile și pune vânzarea pe pauză. `organizer_tenants` asociază ID-urile conturilor EPS cu organizatorii lor în Terraform. Pentru simulatorul local, setează `EPS_LOCAL_OPERATOR_EMAIL` și folosește adresa din inboxul de test. Afișurile noi trebuie publicate în `/assets/` înainte de a fi selectate în portal.

## Starea livrării

| Componentă | Stadiu |
| --- | --- |
| Frontend, stoc, plată simulată, recuperare, invitații și bilete | Traseu local verificat |
| CloudFront, WAF, S3 privat și backend de stare Terraform | Stack de producție pentru frontend |
| Catalog AWS | Publicare cu SSO, stoc persistent pe versiune de ofertă și citire publică prin CloudFront |
| API Gateway regional | Așteaptă un domeniu pentru origine și certificat ACM regional |
| Rezervări pe stoc | Admitere și checkout de vizitator în staging AWS. Worker de expirare în producție |
| Operarea cozii | Admitere în loturi cu limite, pauză și audit. Valkey publică estimări pentru partea din față a cozii. Procedura este în [runbook](infra/RUNBOOK.md#operarea-cozii-de-vânzare) |
| Plăți de test | NETOPIA Sandbox cu revenire, notificări semnate și emitere în catalogul public și în staging |
| Cont cumpărător | Autentificare cu Cognito, sesiune durabilă și pagină de cont |
| Recuperare și invitații | Outbox DynamoDB, SQS și SES în catalogul public |
| Workeri de reconciliere și emitere | Funcții AWS separate pentru checkoutul Sandbox, cu lucru durabil în DynamoDB |
| Portal organizator | Ciorne, publicare, prețuri și pauza vânzării cu audit și acces pe organizator |
| Plăți live | Necesită POS aprobat, chei live și validarea contractului de checkout, status, IPN și refund pentru acel POS |
| Acceptarea de capacitate și recuperare | Necesită un staging dedicat și măsurători conform blueprintului |
