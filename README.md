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

## Deploy

Deploy-ul are loc local, dintr-un checkout curat al commitului publicat pe `main`. Verificările de mai sus se rulează local.

```sh
aws sso login --profile vounder-prod
make bootstrap
make plan
make deploy
```

`make bootstrap` creează backendul Terraform cu versionare S3 și criptare KMS, apoi îi migrează starea. `make deploy` verifică SSO, construiește frontendul și pachetul Lambda, aplică planul și verifică accesul HTTPS și refuzul accesului direct la origini.

CloudFront folosește hostname-ul său implicit în acest increment. Rutele publice `/v1/events`, `/v1/events/{eventId}` și `/v1/discovery/recommendations` folosesc o funcție Lambda read-only, cu acces semnat de CloudFront și catalog persistent în DynamoDB. Publicarea din conturile organizatorilor și stocul de producție sunt etapele următoare.

## Program oficial în catalog

Datele Nibiru și Beach, Please! din 2027 sunt în `catalog/`. Paginile EPS afișează datele, imaginile, programul confirmat și pickupul audio. Sheii propune festivaluri viitoare din program pe baza genurilor publicate. Sursele de import sunt păstrate în datele interne. Imaginile din `catalog/assets/` sunt publicate prin `make deploy` înaintea actualizării datelor. Încărcarea de date folosește tranzacțiile adaptorului DynamoDB.

Pentru un artist cu audio autorizat pentru publicare, adaugă fișierul MP3 în `apps/web/public/audio/` și o intrare sub numele artistului în `catalog/audio-previews.json`. Câmpurile sunt `title` și `src` (de forma `/audio/piesa.mp3`). `startSeconds` stabilește punctul de pornire al fragmentului de maximum 30 de secunde. Fișierele și registrul sunt publicate cu `make deploy`.

```sh
make catalog-plan CATALOG_FILE=catalog/nibiru-2027.json
make publish-catalog CATALOG_FILE=catalog/nibiru-2027.json
```

`catalog-plan` verifică manifestul și identitatea evenimentelor. `publish-catalog` folosește sesiunea SSO `vounder-prod`. Încărcarea primei imagini pentru o intrare deja publicată creează o revizie de catalog și păstrează versiunea anterioară.

## Starea livrării

| Componentă | Stadiu |
| --- | --- |
| Frontend, stoc, plată simulată, recuperare, invitații și bilete | Traseu local verificat |
| CloudFront, WAF, S3 privat și backend de stare Terraform | Stack de producție pentru frontend |
| Catalog AWS | DynamoDB cu PITR și Lambda read-only prin CloudFront, cu publicarea operatorilor de conectat |
| API Gateway regional | Așteaptă un domeniu pentru origine și certificat ACM regional |
| Stoc, Cognito, Valkey, SES, SQS și workeri | Integrarea în AWS rămâne deschisă |
| Plăți live | Necesită adaptorul NETOPIA, POS aprobat și validarea IPN și refund în sandbox |
| Acceptarea de capacitate și recuperare | Necesită un staging dedicat și măsurători conform blueprintului |
