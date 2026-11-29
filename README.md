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
make infra-check
```

## Deploy

Deploy-ul are loc local, dintr-un checkout curat al commitului publicat pe `main`. CI rulează verificările fără acces la contul AWS.

```sh
aws sso login --profile vounder-prod
make bootstrap
make plan
make deploy
```

`make bootstrap` creează backendul Terraform cu versionare S3 și criptare KMS, apoi îi migrează starea. `make deploy` verifică SSO, exportă frontendul, aplică planul și verifică HTTPS, catalogul și blocarea accesului direct la S3. Stackul de producție servește frontendul static. Cumpărarea și datele private sunt disponibile în profilul local. Pentru un domeniu propriu, setează `TF_VAR_public_domain` cu `name` și `zone_id` din Route 53.

## Starea livrării

| Componentă | Stadiu |
| --- | --- |
| Frontend, stoc, plată simulată, recuperare, invitații și bilete | Traseu local verificat |
| CloudFront, WAF, S3 privat și backend de stare Terraform | Stack de producție pentru frontend |
| DynamoDB, Valkey, API Gateway, Cognito, SES, SQS și workeri | Integrarea în AWS rămâne deschisă |
| Plăți live | Necesită adaptorul NETOPIA, POS aprobat și validarea IPN și refund în sandbox |
| Acceptarea de capacitate și recuperare | Necesită un staging dedicat și măsurători conform blueprintului |
