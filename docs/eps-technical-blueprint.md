# EPS — specificație tehnică pentru implementare

Documentul stabilește contractul dintre business, frontend și infrastructură. El poate fi dat unui agent de implementare împreună cu [brief-ul frontend](eps-frontend-brief.md). Prototipul de produs folosește evenimente și plăți fictive. Profilul de producție se validează prin testele și criteriile de lansare de mai jos.

[Produs](#1-produs-și-priorități) · [DDD și porturi](#2-arhitectura-ddd) · [AWS și Terraform](#3-topologia-aws-și-livrarea-cu-terraform) · [API și fluxuri](#4-fluxuri-și-contracte-http) · [Securitate](#5-securitate-și-operare) · [Testare](#6-simulatoare-și-testare) · [Ordinea implementării](#7-ordinea-implementării-pentru-agent)

## 1. Produs și priorități

EPS este motorul de ticketing pentru organizatori. Un organizator configurează un eveniment, tipurile de bilete, capacitatea și ora de deschidere. Un fan poate explora catalogul de festivaluri, concerte și experiențe, poate cumpăra direct de pe pagina evenimentului sau poate cere recomandări de la Sheii AI. După cumpărare, vede comanda în cont sau o recuperează prin e-mail, atribuie biletele participanților și accesează fiecare bilet când este pregătit pentru intrare. La vârf, platforma dozează accesul la cumpărare și păstrează starea comenzilor când plata întârzie.

| Capacitate | Ce produce | Cum măsurăm |
|---|---|---|
| Catalog, pagini de eveniment, oferte și checkout | Descoperire și cumpărare directă, cu sau fără cont | Catalog → eveniment → checkout, comenzi finalizate, abandon pe pas |
| Cont, participanți și bilete | Comenzi recuperabile, bilete atribuite, check-in când este cerut și acces la QR/PDF | Rata de revendicare, timpul până la bilet pregătit pentru intrare, atribuiri finalizate, contacte la suport |
| E-mailuri tranzacționale | Confirmări, acces la comenzi, invitații și notificări pentru bilete | Timp până la trimitere, livrări confirmate, bounce, retrimiteri și invitații acceptate |
| Sheii AI | Recomandă festivaluri după muzică, grup și buget, cu bilete deja selectate | Recomandare → checkout și recomandare → plată, timpul până la prima selecție, procentul care schimbă categoria sugerată |
| Coadă adaptivă | Protejează capacitatea de checkout și reduce comenzile pornite în timpul incidentelor de plată | Intrări unice acceptate, timp în coadă pe cohortă, încetiniri și reveniri, abandon, blocări incorecte |
| Recuperarea comenzii | Confirmă, reia sau compensează o cumpărare întreruptă | Timp până la clarificare, procent rezolvat fără operator, contacte la 1.000 de comenzi, excepții financiare |
| Portal organizator | Publică și operează evenimentul, cu permisiuni și audit | Timp până la prima publicare după activarea contului, intervenții EPS per lansare |

Pentru EPS, coada, ratele, stocul și anti-bot-ul sunt capabilități de bază. Ipotezele de produs testate sunt recomandarea cu acces preselectat, recuperarea vizibilă a comenzii și adaptarea ritmului de admitere pe baza stării checkout-ului. [Termenii EPS](https://event-platform-systems.ro/terms)

### Ținta de capacitate

- **100.000 de sesiuni distincte eligibile la intrarea în vânzare în 10 minute**, aproximativ 167 sosiri/secundă în medie. Testează separat un vârf cu 50.000 sosiri în primul minut, aproximativ 833/secundă înainte de polling și de traficul automat.
- Admiterea, rezervarea, începutul plății, capturarea și emiterea sunt debite separate. Rata de admitere se stabilește din măsurători și limitele comerciale ale procesatorului. Pentru un test sintetic de pornire poți configura 15 admiteri/secundă și apoi crește gradual.
- Profilul de livrare comercială include aproximativ 5.000 bilete/zi ca ipoteză de dimensionare. Un coș poate avea mai multe bilete. Raportează separat biletele, comenzile și încercările de plată.

### Alegeri inițiale

| Decizie | Motiv |
|---|---|
| TypeScript strict, Node.js 24, pnpm workspace, API REST, Next.js cu export static | Limbaj comun și build separat pentru UI, API și procesele de fundal |
| DDD și porturi/adaptoare într-un monolit modular | Domeniile au granițe și tranzacții verificabile. Mai multe funcții AWS rulează din același cod și cumpără izolare de capacitate |
| AWS serverless într-o regiune europeană, cu `eu-central-1` ca alegere inițială | Punct de plecare pentru producție. Confirmă disponibilitatea serviciilor, cotele, latența din România și cerințele de rezidență înainte de lansare |
| DynamoDB pentru date autoritative, Valkey pentru proiecții, SQS pentru lucrări interne | Stocul și banii au o tranzacție durabilă. Citirile din coada pentru fani și e-mailurile se scalează separat |
| NETOPIA prin redirect găzduit, SES pentru e-mail, Cognito/OIDC pentru clienți și operatori, Terraform pentru resurse | Adaptoare de producție explicite. Clienții și operatorii folosesc politici și roluri proprii. Dezvoltarea și load testul folosesc simulatorul |
| Sheii cu recomandări deterministe în prima livrare | Rezultatul se poate explica, testa și reface. Un model generativ poate interpreta ulterior textul liber într-un DTO de preferințe validat |

[Runtime-uri Lambda](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html) · [Export static Next.js](https://nextjs.org/docs/app/guides/static-exports)

## 2. Arhitectura DDD

Separă `domain`, `application`, `adapters` și `bootstrap`. Domeniul exprimă reguli și tranziții prin TypeScript simplu. Application implementează cazuri de utilizare și definește porturile necesare. Adaptoarele traduc evenimente HTTP, datele din DB și răspunsurile furnizorilor. Bootstrap alege implementările, validează configurația și pornește fiecare handler.

| Context | Model și reguli | Interacțiune |
|---|---|---|
| Organizers | `Organizer`, `StaffMembership`, `Role`. Fiecare comandă de administrare derivă tenant-ul din actorul autentificat | Admin API publică în Catalog. Auditul consemnează actorul, obiectul și motivul |
| Accounts | `CustomerProfile`, `CustomerIdentity`, `GuestOrderProof`, `ResourceSession`. Leagă profilul de identitatea OIDC verificată și acordă acces la resurse cu scop explicit | Expune `/me` și validează revendicări. Commerce rămâne autoritatea pentru legătura comandă–cumpărător |
| Catalog | `Event`, `Sale`, `TicketOffer`, `PriceTier`, tipuri de experiență, lineup, program, informații de acces. Evenimente `DRAFT → PUBLISHED → CLOSED`. Versiuni de ofertă independente de draft | Publică instantanee pentru catalog, Sheii și pagina evenimentului. Definește oferta utilizabilă la rezervare |
| Discovery | `Preferences`, `Recommendation`. Citește catalog și disponibilitate orientativă, rang după gen, compatibilitate de grup și preț | Oferă `eventId`, `offerId`, `offerVersion`, cantitate, prețuri și explicație. Inventarul va valida a doua oară |
| Admission | `SaleQueue`, `QueueEntry`, `AdmissionPermit`, `AdmissionRate`. Un loc per sesiune și rundă. Permisul are expirare și e legat de sesiune și rundă | Primește semnale despre capacitate și sănătatea plății. Emite permise pentru rezervare |
| Commerce | `OfferInventory`, `Reservation`, `Order`, `PaymentAttempt`, `RefundIntent`. Stoc, preț, comenzi și stări financiare | Are o tranzacție pentru invariantul stoc–comandă–plată. Aplică semnalele normalizate ale procesatorului |
| Fulfillment | `Ticket`, `TicketHolder`, `AttendeeInvitation`, `OnlineCheckIn`, `GateScan`. Un bilet per unitate achitată, acces la QR după politica evenimentului, scanare reușită o singură dată | Consumă `OrderCaptured`. Publică `TicketsIssued`, `TicketInvitationCreated` și `TicketAccessReady` |
| Communications | `Delivery`, șabloane, dedupe și retry. Retrimiterea unui e-mail reutilizează resursele și biletele emise | Consumă evenimente de comandă, bilete, invitații și rambursare. Expune indicatori de trimitere și procesare |

Commerce și Admission împart în această implementare o graniță tranzacțională punctuală pentru consumul unui permis și crearea rezervării. Modelele rămân distincte. Dacă extragi ulterior unul într-un serviciu separat, proiectează protocolul de confirmare/compensare și demonstrează aceleași invariante înainte de schimbare.

### Dependențe de cod și structură

```text
apps/
  web/                             # Next.js, client OpenAPI, afișare și orchestrare UI
  api/                             # entry points HTTP API Gateway / HTTP local
  workers/                         # entry points admission, PSP, tickets, mail, outbox
packages/
  core/
    src/{organizers,accounts,catalog,discovery,admission,commerce,fulfillment,communications}/
      domain/                      # agregate, value objects, evenimente de domeniu
      application/                 # use cases și porturile de intrare/ieșire
  contracts/                       # OpenAPI și scheme versionate pentru evenimente
  adapters/
    {dynamo,valkey,sqs,ses,netopia,cognito,s3,local}/
  bootstrap/                       # composition roots și configurație specifică profilului
tests/
  contracts/                       # suite comune executabile pentru fiecare adaptor
  integration/
  e2e/
  load/
infra/                             # Terraform
```

- `domain` importă standard library și cod din propriul domeniu. `application` importă domeniul și contracte interne explicite. Importul cross-context intră prin comandă/query/eveniment public. SDK-urile AWS, NETOPIA, Next.js, evenimentele Lambda, JSON HTTP și cheile DynamoDB apar în adaptoare sau entry points. Verifică această direcție în CI prin reguli de import.
- Modelează `Money` în bani întregi cu monedă explicită, `Quantity` întreg pozitiv în limitele ofertei, `Instant` UTC și identificatori tipați. Convertește în formatele furnizorilor la margine. Formatul de afișare folosește lei și locale românesc.
- Injectează `Clock` și `IdGenerator`. Folosește erori de business tipate, rezultate deterministe, entități cu versiune și tranziții explicite. Transportul mapează erorile în HTTP, iar workerul le mapează în retry, dead letter sau închidere business.
- Folosește reprezentări separate pentru agregat, DTO HTTP, schemă de eveniment și item din baza de date. DTO-ul este validat la intrare. Schema de eveniment include `id, type, version, occurredAt, tenantId, aggregateId, correlationId` și payload minimal.
- Pentru o mutație critică, calculează schimbarea în use case și execută o singură operație condițională a portului. Evită o secvență de apeluri la repository care simulează o tranzacție. Publicarea în sistemul de mesagerie pornește din outbox-ul durabil.

### Contracte ale adaptoarelor

| Port în aplicație | Garanție | AWS inițial | Alternativă |
|---|---|---|---|
| `CatalogReadRepository`, `OrganizerRepository` | Versiune și acces pe tenant. Citirile publice servesc numai date publicate | DynamoDB | PostgreSQL |
| `CommerceStore` | Tranzacții condiționale pentru rezervare, expirare, finalizare și outbox | DynamoDB `TransactWriteItems` | PostgreSQL cu tranzacții, unicitate și CAS/locking |
| `AdmissionStore` | Join idempotent, ordine durabilă, lease cu fencing, permis unic și consum atomic cu rezervarea | DynamoDB | PostgreSQL cu index și blocări condiționale |
| `QueueProjection`, `EventPublicCache` | Citiri rapide cu prospețime indicată. Pierderea datelor permite reconstrucție | ElastiCache Serverless pentru Valkey | Redis, memorie locală pentru demo, alt KV cu contract echivalent |
| `EventPublisher`, `EventConsumer` | Livrare cel puțin o dată, retry și deduplicare la consum. Ordering explicit acolo unde este necesar | DynamoDB Streams ca semnal + relay, SQS Standard și DLQ | PostgreSQL outbox + RabbitMQ sau alt broker |
| `PaymentGateway`, `PaymentNotificationVerifier` | Creează sesiune găzduită, normalizează observații PSP, consultă starea și inițiază creditul când e permis | NETOPIA | Simulator local, BT iPay sau alt PSP prin adaptor dedicat |
| `TicketStore`, `TicketDocumentStore` | Atribuire, invitații, scanare condițională și documente private cu versiune | DynamoDB, S3 | PostgreSQL și storage compatibil |
| `Mailer`, `NotificationDeliveryStore` | Mesaje pe șabloane, dedupe, status și retrimiteri controlate | SES, DynamoDB | Mailpit/SMTP, Resend și un store compatibil |
| `IdentityVerifier`, `SessionStore`, `CustomerRepository` | Identitate OIDC verificată, sesiune cu scop și durată și profil persistent independent de IdP | Cognito/OIDC și DynamoDB | IdP OIDC diferit, PostgreSQL |
| `Scheduler`, `Clock`, `Metrics` | Declanșează lucru recuperabil, emite timp și telemetrie fără logică de business | Step Functions/Scheduler, sistem, CloudWatch/OpenTelemetry | Worker cron, clock fix, orice colector OTLP |

Ca să schimbi infrastructura, scrii adaptorul, rulezi aceleași teste de contract și îl selectezi din composition root. Pentru mutarea datelor, exportă cu schemă, importă în shadow, compară inventarul și comenzile pe tenant, migrează incremental și mută singurul scriitor cu un prag clar de rollback. Pentru PSP, fiecare încercare reține furnizorul și contul merchant. Încercările în curs și rambursările se închid prin adaptorul cu care au pornit. O schimbare de framework înlocuiește handlerul și mapping-ul HTTP, lăsând use case-urile invocabile direct.

### Forma unui port tranzacțional

Portul acceptă date de business deja validate în use case și întoarce un rezultat de domeniu. În implementarea DynamoDB, adaptorul mapează precondițiile pe `ConditionExpression`. În PostgreSQL, implementează aceleași precondiții prin versiuni, unicitate și locking în tranzacție. Exemplul indică forma contractului. Tipurile agregatelor se declară în contextul propriu.

```ts
interface CommerceStore {
  createReservation(input: ReserveStock): Promise<ReserveStockResult>;
  replaceReservation(input: ReplaceStock): Promise<ReplaceStockResult>;
  releaseExpired(input: ReleaseExpired): Promise<ReleaseExpiredResult>;
  startOrder(input: CreateOrder): Promise<CreateOrderResult>;
  applyCapture(input: ApplyVerifiedCapture): Promise<ApplyCaptureResult>;
}

type ApplyCaptureResult =
  | { kind: 'allocated'; orderId: OrderId }
  | { kind: 'refund-required'; orderId: OrderId; refundId: RefundId }
  | { kind: 'already-applied'; orderId: OrderId }
  | { kind: 'review-required'; orderId: OrderId };
```

`ApplyVerifiedCapture` conține observația normalizată, identificatorul încercării, suma și moneda, timpul sursei verificate și timpul procesării, plus precondițiile calculatorului de tranziții. Adaptorul oferă atomicitate pentru tranzacția aleasă în application. La conflict citește starea nouă și reexecută politica, cu retry limitat și idempotență durabilă. Răspunsurile AWS, SQL și PSP sunt traduse la margine.

### Model de date pentru adaptorul inițial

Definește tabelele pe granițele de operare și stabilește accesul prin chei și indecși. Exemplul de chei este punctul de plecare al adaptorului. Tranzacțiile pot scrie în tabelele Commerce și Admission din aceeași regiune.

| Familie de date | Cheie și acces dominant |
|---|---|
| Catalog | `EVENT#eventId` + draft, versiune publicată și oferte. Index per `tenantId` pentru administrare și proiecție publică indexată pentru catalog și Discovery |
| Conturi și revendicări | Identitate unică pe `issuer + subject`, profil după `customerId`, sesiuni pe hash-ul credentialului opac. Granturi de revenire sau invitație indexate pe hash, cu scop, termen și stare de consum |
| Sesiuni și coadă | Sesiune după hash-ul identificatorului opac. Dedupe `saleId + sessionId`. Registru ordonat pe `SALE#saleId#SHARD#bucket` și `cohort#serverOrder#sessionId`. Permis cu lookup pe sesiune și rundă |
| Inventar și hold | Inventar per `eventId + offerId`. Hold după `reservationId`, index rar pe due bucket și termen pentru expirare. Folosește citire consistentă la conflictul de stoc |
| Comenzi și plăți | Order după `orderId`, încercări sub agregat, cheie unică de corelare `provider + merchant + merchantOrderId`. Index rar pe lucrări financiare scadente. Refund intent unic per captură și motiv |
| Inbox, outbox și emitere | Intrări după ID stabil verificat sau fingerprint și actor/provider. Outbox pending indexat după termen și shard. Bilete per `orderId + lineId + unitIndex`. Proiecții de listă pe cumpărător și deținător, plus lookup separat al referinței de scanare. Autorizează lectura finală din registrul primar |

Tenant-ul și drepturile sunt verificate la fiecare acces. Evită accesul prin scanare completă pentru polling, tick și joburi periodice. Indexul cu consistență eventuală poate descoperi lucru întârziat. Condiția din operația autoritativă validează din nou lease-ul, versiunea sau termenul.

## 3. Topologia AWS și livrarea cu Terraform

```mermaid
flowchart LR
  Browser["Browser fan și operator"] --> CF["CloudFront + AWS WAF"]
  NP["NETOPIA"] -->|"IPN semnat"| CF
  CF -->|"site static"| S3["S3 privat + OAC"]
  CF -->|"HTTPS /v1/*"| AG["API Gateway REST regional + WAF regional"]
  AG --> API["Lambda public / checkout / webhook / admin"]
  AG --> QAPI["Lambda sesiune / coadă"]
  QAPI --> VK["Valkey Serverless privat"]
  QAPI --> DB["DynamoDB date autoritative + outbox"]
  API --> DB
  SF["Scheduler + Step Functions Standard"] --> A["Lambda tick de admitere"]
  A --> DB
  A --> VK
  DB --> RELAY["DynamoDB Streams + relay / sweeper"]
  RELAY --> Q["SQS Standard / DLQ per flux"]
  Q --> W["Lambda PSP / reconciliere / bilete / mail"]
  W --> DB
  W --> NP
  W --> SES["SES"]
  W --> T["S3 privat pentru documente"]
  API --> IDP["OIDC / Cognito"]
```

- CloudFront servește bucketul static prin Origin Access Control. `/v1/*` ajunge la API Gateway REST regional prin custom domain, cu cache dezactivat pentru metode și răspunsuri personalizate. Configurează originea API cu antet separat introdus de CloudFront, verificat în WAF regional, plus endpoint-ul implicit `execute-api` dezactivat. Antetul este o credențială de origine și se rotește. Exclude ruta IPN de la challenge-ul interactiv păstrând controlul originii, verificarea semnăturii și limitele specifice.
- Next.js exportă shell-uri statice pe rute stabile, de exemplu `/evenimente/`, `/event/?slug=...`, `/checkout/`, `/order/?id=...`, `/cont/` și `/ticket/?id=...`. Evenimentele publicate la runtime și datele private sunt încărcate din API. Rezolvă maparea S3 pentru `/cale/` → `/cale/index.html` printr-un rewrite CloudFront limitat la rutele statice permise. Păstrează fișierele JS/CSS cu nume hash și TTL lung. HTML-ul și catalogul au politici de cache distincte. Cookie-urile și răspunsurile private rămân în calea API.
- Lambda pentru coadă și tick rulează în subrețele private cu SG limitat la serviciile necesare. Folosește Valkey TLS, endpoint gateway DynamoDB și endpoint-uri private pentru alte servicii când acele funcții le apelează. Cache-ul folosește autentificare IAM dacă este suportată de clientul și profilul selectat și reînnoiește tokenul pentru conexiuni noi. Funcțiile Lambda care apelează NETOPIA pot rula în afara VPC-ului și au roluri distincte. Cerința de IP de ieșire fix se confirmă cu NETOPIA și schimbă doar rețeaua adaptorului.
- Separă funcțiile și cotele pentru intrare/polling, checkout, webhook și workeri. Rezervă capacitate pentru IPN, inclusiv la trafic automat și polling intens. SQS are cozi și DLQ independente pentru start/reconciliere PSP, emitere și e-mail. Limitează concurența pe coada PSP și per merchant.
- ElastiCache este o proiecție recuperabilă. Cache-ul, modelul de rang și cheile sunt separate de obiectele de domeniu. Optimizează citirile pe shard și evită un singur sorted set global suprasolicitat. Pregătește capacitatea tabelei, indecșilor, cache-ului, gateway-ului și Lambda pe baza testului.

[CloudFront și protecția origin API](https://docs.aws.amazon.com/whitepapers/latest/aws-best-practices-ddos-resiliency/protecting-api-endpoints-bp4.html) · [WAF pentru REST API](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-control-access-aws-waf.html) · [ElastiCache IAM](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth-iam.html) · [Scalare ElastiCache Serverless](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Scaling-serverless.html) · [DynamoDB warm throughput](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/warm-throughput.html)

### Organizare Terraform

```text
infra/
  bootstrap/                  # bucket de state, KMS, versioning, OIDC pentru CI
  modules/
    edge/                     # ACM global, CloudFront, OAC, WAF global și DNS public
    network/                  # VPC, subrețele, SG, Dynamo endpoint
    persistence/              # tabele, GSI, TTL de GC, streams, PITR, Valkey
    messaging/                # SQS, DLQ și politici de publicare
    compute/                  # IAM, Lambda, event sources, API, WAF/certificat regional
    workflows/                # EventBridge Scheduler și Step Functions
    identity-and-delivery/    # IdP, SES identity, storage de bilete, referințe la secrets
    observability/             # logs, dashboards, alarms și bugete
  environments/{dev,staging,prod}/
```

1. Pornește `bootstrap` cu rol temporar aprobat, apoi migrează state-ul de bootstrap în backend-ul securizat. Folosește conturi AWS distincte pentru producție și non-producție, state separat per mediu, S3 cu versioning, public access block, SSE-KMS și `use_lockfile = true`. Protejează state-ul și artefactele de plan.
2. Definește providerul regional și aliasul `aws.edge` în `us-east-1` pentru certificatul CloudFront și Web ACL-ul global. Certificatul API regional rămâne în regiunea lui. Commit la `.terraform.lock.hcl` și intervale explicite pentru versiuni. Alege medii prin director și variabile, cu identități separate.
3. Terraform gestionează resursele, politicile și referințele către Secrets Manager. Populează cheile merchant și secretele de sesiune pe canal separat. Origin header-ul introdus de CloudFront poate ajunge în state. Restricționează accesul și redactează-l din loguri. Folosește roluri OIDC CI cu trust limitat la repo, branch și mediu.
4. Pipeline-ul construiește frontendul și pachetele Lambda, publică artefacte cu hash, rulează `terraform fmt -check`, `init`, `validate` și `plan`. `apply` consumă planul aprobat al aceluiași commit cu identitatea de mediu. Pentru Lambda folosește versiuni și aliasuri pentru rollout/rollback. Pentru UI încarcă asset-urile înaintea HTML-ului. Protejează resursele durabile de ștergere accidentală.
5. Verifică după deploy DNS, TLS, ocolirea originii, CSP, livrarea de e-mail, mapping-ul webhook și fluxul smoke complet. Separă planul de date/migrare de `terraform apply`. În staging folosește simulatorul sau merchant-ul sandbox cu semnale vizibile de mediu.

Leagă modulele prin output-uri explicite. Network furnizează subnet și SG IDs. Persistence furnizează tabele, stream și endpoint Valkey. Messaging furnizează URL-uri și ARN-uri de cozi. Identity and delivery furnizează identitățile de serviciu, storage și referințe la secrete. Compute consumă aceste contracte și publică ARN-urile Lambda și hostname-ul API. Workflows și edge consumă output-urile compute. Evită dependențele circulare la nivel de module. Build-ul aplicației furnizează cheile artefactelor și hash-urile lor.

Composition root validează la pornire profilul `local|aws-staging|aws-prod` și variabile precum `COMMERCE_TABLE`, `ADMISSION_TABLE`, `VALKEY_ENDPOINT`, `PAYMENT_QUEUE_URL`, `PSP_SECRET_ARN` și `PUBLIC_ORIGIN`. Definește limitele de runtime, accesul la secrete și permisiunile pe artefacte în infrastructură. Regulile comerciale pe eveniment și merchant, cum ar fi prețul, stocul și pauza, rămân date administrate și auditate.

```bash
terraform -chdir=infra/environments/staging init -backend-config=backend.hcl
terraform -chdir=infra/environments/staging validate
terraform -chdir=infra/environments/staging plan -var-file=staging.tfvars -out=staging.tfplan
terraform -chdir=infra/environments/staging apply staging.tfplan
```

[Backend S3 Terraform](https://developer.hashicorp.com/terraform/language/backend/s3) · [Regiunea certificatului CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html)

## 4. Fluxuri și contracte HTTP

Toate exemplele sunt sub `/v1`, same-origin. Descrie DTO-urile și erorile în OpenAPI și generează clientul folosit de frontend. Pentru POST/PATCH relevante, folosește `Idempotency-Key` cu scopul `actor/sesiune + operație`, hash al payloadului normalizat și răspunsul sau identificatorul durabil rezultat. Refolosirea aceleiași chei cu alt payload dă `409 IDEMPOTENCY_CONFLICT`. Durata de retenție urmează fereastra operației și reconcilierea. Tokenul DynamoDB de tranzacție oferă o fereastră limitată, iar idempotency record-ul aplicației acoperă reveniri ulterioare.

| Metodă și rută | Contract minim |
|---|---|
| `GET /v1/events`, `GET /v1/events/{eventId}` | Catalog paginat cu filtre `type, from, to, city, genre, q, cursor` și lookup după `slug`. Detaliul include programul, lineup-ul, locația, regulile de acces, starea vânzării și ofertele cu preț, versiune și disponibilitate orientativă |
| `POST /v1/discovery/recommendations` | `{genres, party, quantity, budget}` → lista `{eventId, eventSlug, name, offerId, offerVersion, accessType, quantity, unitPriceMinor, totalMinor, currency, reason}` cu metadate de afișare |
| `POST /v1/events/{eventId}/queue` | Creează sau recuperează sesiunea publică și intrarea unică pentru vânzarea activă. Dacă admiterea e liberă, emite permis pentru același flux. Răspuns cu starea curentă |
| `GET /v1/events/{eventId}/queue` | `{state, saleId, nextPollMs, positionEstimate?, etaRange?, permitExpiresAt?}`. Semnalele de rang/ETA sunt opționale. Permisul se citește server-side în contextul sesiunii |
| `POST /v1/reservations` | `{eventId, offerId, offerVersion, quantity}` → `{reservationId, expiresAt, unitPriceMinor, totalMinor, currency, version}`. Revalidează permisul, oferta, cantitatea și stocul |
| `PATCH /v1/reservations/{reservationId}` | `{offerId, offerVersion, quantity, version}`. Înlocuiește atomic alocarea înainte de pornirea plății, în limitele aceleiași sesiuni. Eșecul păstrează rezervarea anterioară |
| `POST /v1/orders` | `{reservationId, buyer}` → `{orderId, status, paymentStatus, paymentRedirectUrl?, nextPollMs?}`. Un singur Order per rezervare. Buyer conține datele cerute de checkout, nu date de card |
| `GET /v1/orders/{orderId}` | Returnează starea, totalul, acțiunea permisă și opțional URL-ul validat al plății sau biletele, cu verificare de proprietate la citire. Polling adaptiv cât timp e nevoie |
| `POST /v1/orders/{orderId}/payment-attempts` | Pornește altă încercare pentru aceeași comandă numai după un rezultat terminal fără capturare, dacă rezervarea este încă validă. Aplică aceeași idempotență |
| `POST /v1/webhooks/netopia` | Primește și verifică IPN pe corpul original, scrie inboxul și răspunde conform API-ului PSP |
| `/v1/admin/events, /v1/admin/sales, /v1/admin/orders` | Liste separate pe tenant și operații explicite pentru draft, publish, pauză, reluare, reducerea ritmului și cerere de compensare autorizată. Fiecare comandă scrie audit |

### Contracte pentru cont, participanți și bilete

| Metodă și rută | Contract și actor |
|---|---|
| `GET /v1/auth/login`, `GET /v1/auth/callback`, `POST /v1/auth/logout` | Intrare prin OIDC, inclusiv înregistrare și verificare e-mail la IdP, schimb de cod pe server și închiderea sesiunii. Continuarea se limitează la rute EPS aprobate |
| `GET /v1/me`, `GET /v1/me/orders`, `GET /v1/me/tickets` | Profil sumar, pagini de comenzi deținute și bilete accesibile. Listele sunt limitate la identitatea din sesiune. Biletele pot proveni din achiziție proprie sau din invitație |
| `POST /v1/session/order-links` | `{email, orderReference}` solicită un link de recuperare. Răspuns generic `202`; dacă datele corespund și limita permite, trimite către adresa păstrată la comandă |
| `POST /v1/session/order-claims` | `{mode, token?, orderId?}`. `VIEW` schimbă tokenul într-o dovadă de acces restrânsă la comandă. `ATTACH` leagă explicit comanda de contul verificat folosind tokenul sau dovada de acces existentă. Consumul, scopul și scrierea se verifică atomic |
| `GET /v1/orders/{orderId}/tickets` | Sumarul celor `N` bilete și progresul atribuirii, pentru cumpărătorul autorizat. Include `ticketId, accessType, assignmentStatus, onlineCheckIn, admissionStatus, nextAction` fără credentiale de scanare |
| `GET /v1/tickets/{ticketId}` | Detaliul biletului și, când biletul este `READY` și actorul are drept de acces, conținutul QR sau referința pentru afișare. Răspuns privat cu `Cache-Control: no-store` |
| `PATCH /v1/tickets/{ticketId}/attendee` | `{firstName, lastName, requiredFields?, version}`. Atribuie persoana sau modifică datele permise de politică, cu validare pe server, versiune și audit |
| `POST /v1/tickets/{ticketId}/invitations`, `DELETE /v1/tickets/{ticketId}/invitations/{invitationId}` | Cumpărătorul invită la o adresă sau revocă invitația neacceptată, conform politicii. Creează outbox în tranzacție. Actualizarea este condiționată de starea biletului |
| `POST /v1/session/ticket-invitation-claims` | `{token}` revendică invitația în sesiune limitată la bilet sau în contul participantului cu adresa verificată corespunzătoare. Acordă acces la biletul respectiv |
| `POST /v1/session/ticket-links`, `POST /v1/session/ticket-access-claims` | Solicită acces pentru un bilet deja atribuit cu `{email, ticketReference}`, răspuns generic `202`. Schimbă linkul trimis de EPS într-o sesiune limitată la acel bilet, fără să schimbe atribuirea |
| `POST /v1/tickets/{ticketId}/check-in` | Check-in-ul online al fanului, dacă evenimentul îl cere și atribuirea este completă. Verifică datele/politica și întoarce starea biletului |
| `GET /v1/tickets/{ticketId}/document` | Autorizează actorul și starea biletului, apoi răspunde cu redirect la un PDF privat cu durată scurtă. Poate răspunde `202` când documentul se pregătește |
| `POST /v1/orders/{orderId}/notifications/resend` | Retrimite un mesaj eligibil la destinatarul deja asociat. Necesită cumpărător autorizat și are cooldown și limite. Invitațiile expirate se emit din operația de invitație, cu dovadă nouă |
| `POST /v1/admin/events/{eventId}/scans` | Scanare la poartă pentru operator cu acces la eveniment. Primește credentialul de acces și un ID idempotent al scanării. Acceptă o singură intrare per bilet |

**Stările publice ale cozii** sunt `WAITING`, `ADMITTED`, `SOLD_OUT`, `CLOSED`, `PAUSED` și `EXPIRED`. `ADMITTED` poate fi imediat în regimul normal. `PAUSED` păstrează intrarea activă și permite citirea statusului.

**Stările publice ale comenzii** sunt `PAYMENT_STARTING`, `PAYMENT_READY`, `PAYMENT_VERIFYING`, `PAYMENT_FAILED`, `TICKETS_ISSUING`, `TICKETS_READY`, `EXPIRED`, `REFUND_PENDING`, `REFUNDED` și `SUPPORT_REVIEW`. `TICKETS_READY` indică lista de bilete emise. Eligibilitatea pentru intrare se calculează per bilet, după atribuire și check-in. Definește maparea într-un mapper pur pe baza stărilor interne. Expune `nextAction` ca `WAIT`, `REDIRECT`, `RETRY_PAYMENT`, `VIEW_TICKETS`, `CONTACT_SUPPORT` sau `NONE`. Calculează `RETRY_PAYMENT` pe baza încercării și a termenului de rezervare.

Erorile relevante folosesc un corp comun `{code, message, retryable, correlationId}`. Coduri stabile: `WAITING_ROOM_REQUIRED`, `PERMIT_EXPIRED`, `OFFER_CHANGED`, `OUT_OF_STOCK`, `RESERVATION_EXPIRED`, `RATE_LIMITED`, `PAYMENT_UNCERTAIN`. Pentru limitare răspunde cu `429` și `Retry-After`. O stare de plată incertă existentă se exprimă în resursa comenzii. Autorizează orice ID, inclusiv la citirea statusului.

### 4.1 Organizator → publicare → catalog sau Sheii → checkout

1. După activarea contului, organizatorul creează draftul, tipul evenimentului, categoriile și capacitatea, prețurile, lineup-ul, programul, locația, limitele per comandă, ora de deschidere și regulile de acces. Publicarea validează oferta și salvează o versiune imutabilă. Tipurile inițiale sunt `FESTIVAL`, `CONCERT`, `SHOW`, `SPORT` și `EXPERIENCE`. Campingul sau accesul pe zile pot avea oferte proprii cu stoc distinct când organizatorul le publică. Snapshot-ul rezervat își păstrează suma, moneda și politica asociată.
2. Catalogul este ruta publică principală pentru explorare. Aplică filtrele înainte de paginarea pe cursor și oferă link partajabil spre pagina evenimentului. Afișează conținutul publicat, inclusiv când vânzarea este viitoare, în curs, în pauză sau epuizată. Programul are timpi UTC și fusul IANA al locației pentru afișare. Pagina festivalului oferă alegerea directă a biletului și consumă același flux de admitere și rezervare ca o recomandare.
3. Sheii colectează unul sau mai multe genuri, tipul grupului, cantitatea și un plafon pe persoană. DTO-ul poate folosi `party=SOLO|DUO|CREW` și `budget=SARAC|BOGAT|UNLIMITED`. Verifică dacă cantitatea se potrivește tipului de grup și limitei produsului. Valorile demo sunt 350 lei și 650 lei. În producție preia regulile publicate și afișează suma.
4. Filtrează evenimente publicate cu gen compatibil și cel puțin o categorie sub plafon, cu disponibilitate pentru tot grupul conform citirii orientative. Alege acces standard, Golden Circle ori echivalent, respectiv VIP ca preferințe pentru cele trei bugete. În caz de limită sau stoc insuficient, coboară categoria și explică. Reordonează cu o regulă stabilă după gen, potrivire de grup și preț. Salvează preferințele pentru reluare doar dacă produsul și consimțământul cer asta.
5. „Mergi la plată” pornește în fundal obținerea permisului. Dacă intrarea este imediată, creează rezervarea și deschide checkout-ul deja configurat. La vârf afișează coada. După admitere, încearcă rezervarea pe aceeași selecție. Dacă oferta sau prețul s-a schimbat, cere confirmarea utilizatorului pentru alternativa disponibilă.
6. În MVP procesează o comandă pentru un eveniment și o categorie. Dacă utilizatorul schimbă categoria sau cantitatea înainte de plată, recalculează și mută stocul într-o singură operație. Verifică noua versiune și afișează totalul actual înainte de confirmare. Checkout-ul acceptă cumpărare din cont sau ca vizitator, cu aceeași validare de stoc și plată.

Un LLM viitor poate propune `genres` sau `party` din text și poate explica rezultatele returnate. Izolează interpretarea într-un port opțional cu timeout și fallback către selecția structurată. Regula de recomandare, stocul, prețul, identitatea și plata rămân decizii ale aplicației.

### 4.2 Intrare în coadă, admitere și recuperare

```mermaid
stateDiagram-v2
  [*] --> Waiting: join acceptat de server
  Waiting --> Admitted: tick și capacitate disponibilă
  Waiting --> Paused: checkout sau PSP degradat
  Paused --> Waiting: circuitul revine
  Waiting --> SoldOut: stoc comercial epuizat
  Admitted --> Reserved: permis consumat și stoc rezervat atomic
  Admitted --> Expired: termen permis depășit
  Reserved --> [*]
  Expired --> [*]
  SoldOut --> [*]
```

- `join` validează lansarea și sesiunea, apoi scrie idempotent în DynamoDB. Cookie-ul public cu identificator opac și semnătură rezistă reîncărcării și mai multor taburi din același browser; modelul autoritativ al sesiunii, intrarea și permisul rămân în stocarea durabilă. Un ID furnizat de browser nu autorizează rezervarea.
- Ordonează cohortele după momentul acceptării server-side. În modelul inițial, folosește un index durabil sortat pe partiții ale `saleId`, cu un tie-break stabil. Tick-ul alege dintre capetele deja comise ale shard-urilor, sub un lease cu fencing și verificări condiționale. Publică politica de încadrare pe cohorte, inclusiv comportamentul la revenirea după expirare. Ordinea din aceeași fereastră de intrare este aproximativă. Planul de buget și categoria nu influențează prioritatea.
- Valkey servește statusul scurt și poziția/ETA estimată, materializate pe shard sau cohortă. Proiecția are versiune/prospețime. Un status învechit poate ascunde ETA. Emiterea permisului se confirmă în DB. În cădere Valkey, păstrează intrările existente, pune admiterile pe pauză, aplică rate-limit și oferă răspuns generic de așteptare. Un fallback DynamoDB are buget fix pentru verificări individuale, apoi proiecția se reconstruiește gradual din registru.
- Execută admiteri în batch la ~5 secunde printr-un workflow Step Functions Standard activ per vânzare. Fereastra workflow-ului este limitată și continuarea are număr de generație. Un job periodic verifică execuțiile pierdute. Tick-ul cu lease scrie progresul și permisele condițional. Ține cont de limitele de istoric ale workflow-ului și rezervă cotele în cont. Scheduler singur are rezoluție de minut.
- Bugetul de admitere consideră limita operatorului, stocul, permisele încă neconsumate, erorile și latența la checkout, numărul și vechimea plăților neclare, plus limita merchant. Cu semnale expirate sau prag critic, micșorează ori oprește admiterile. Revino treptat după mai multe ferestre sănătoase și respectă pauza explicită a operatorului. Checkout-urile deja începute și IPN-urile au capacitate separată.
- Proiectează polling jittered de circa 20–30 secunde pentru sesiuni îndepărtate, mai des când se apropie admiterea, cu backoff server-side, `Retry-After` și un tab activ per browser. La 100.000 utilizatori care verifică la 15 secunde, doar polling-ul înseamnă aproximativ 6.700 RPS. Testează separat cota regională, fan-out-ul, traffic shaping și clientul care revine din background.
- Permisul e legat de `saleId`, sesiune și termen. `reserve` îl consumă în aceeași tranzacție cu hold-ul și stocul. Retry-ul idempotent întoarce același hold. Verifică timpul pe server la fiecare comandă. Admiterea dă acces la încercarea de rezervare. Oferta se rezervă numai la commit. Dacă o rezervare e respinsă din cauza ofertei, un permis încă valid poate fi refolosit pentru o alternativă. Dacă tot stocul rămas este în hold, afișează o indisponibilitate temporară. Folosește `SOLD_OUT` doar după confirmarea epuizării comerciale.

[Cote API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/limits.html) · [Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/service-quotas.html) · [EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html)

### 4.3 Stoc și concurență

Invariantul per ofertă este `available + held + sold = capacity`, fără valori negative. `reserve` actualizează oferta doar dacă `available >= quantity` și versiunea comercială este încă activă. `replaceReservation` păstrează prețul nou confirmat și mută alocarea atomic. Dacă se schimbă doar cantitatea în aceeași ofertă, aplică delta într-o singură actualizare. În DynamoDB, o tranzacție poate include condiții și scrieri pe mai multe item-uri, însă aceeași operație trebuie să combine condiția cu update-ul unui item comun.

Modelează `ACTIVE → PAYMENT_PENDING → SOLD` și `ACTIVE/PAYMENT_PENDING → RELEASED` prin operații condiționale. Pentru un hold fără plată, accesul expiră la `expiresAt`. Pentru o încercare ambiguă, poate exista o fereastră suplimentară, limitată și configurată per merchant, după care poziția se eliberează. Indexul de expirare alimentează workerul, iar fiecare comandă verifică termenul și starea. TTL DynamoDB servește curățarea datelor conform retenției. Orice capturare primită după ce workerul a eliberat stocul pornește compensarea. Dacă semnalul de capturare e procesat după termen, dar hold-ul încă deține alocarea, o finalizează doar dacă politica de cutoff o permite. Altfel eliberează și pornește compensarea atomic.

Măsoară conflictul pe inventarul cu cea mai mare cerere. Pornește cu un contor per ofertă și rate-limiting de admitere. Introdu shard-uri cu bugete alocate și reconciliere a sumei când măsurătorile justifică. Nicio pereche de shard-uri nu poate aloca aceeași unitate. Prin teste de concurență verifică ultimul bilet, ultimul loc dintr-o tranșă, schimbarea ofertei și expirarea în paralel cu capturarea.

[Tranzacții DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html) · [TTL și item-uri expirate](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ttl-expired-items.html)

### 4.4 Checkout NETOPIA, IPN, reconciliere și refund

```mermaid
sequenceDiagram
  participant Fan
  participant EPS as EPS Checkout API
  participant DB as Store autoritativ
  participant Work as Worker plăți și emitere
  participant NP as NETOPIA
  Fan->>EPS: POST /orders pentru rezervare
  EPS->>DB: Order + Attempt + outbox atomic
  EPS-->>Fan: orderId și starea curentă
  Work->>DB: Ia lease pe încercare și persistă corelația
  Work->>NP: Pornește checkout-ul găzduit
  Work->>DB: URL validat sau rezultat încă incert
  Fan->>EPS: GET order
  EPS-->>Fan: paymentRedirectUrl dacă e gata
  Fan->>NP: Plată în pagina procesatorului
  NP-->>Fan: Redirect către pagina EPS
  NP->>EPS: IPN verificabil
  EPS->>DB: Inbox durabil și dedupe
  EPS-->>NP: ACK conform NETOPIA
  Work->>DB: Aplică rezultatul și scrie outbox în tranzacție
  alt Capturat și alocare validă
    Work->>DB: SOLD și OrderCaptured, apoi bilete unice
  else Capturat și alocare eliberată
    Work->>DB: RefundIntent unic și stare RefundPending
    Work->>NP: Inițiază creditul cu reconciliere
  end
  Fan->>EPS: GET order sau revenire din link
  EPS-->>Fan: Bilete, status de verificare sau rambursare
```

- Salvează suma în bani, moneda, identitatea merchant, furnizorul și `paymentAttemptId` înainte de apel. Mapează ID-ul unic per încercare la `orderID` extern. Adaptorul NETOPIA v2 pornește sesiunea prin `/payment/card/start`, primește URL-ul găzduit, verifică schema HTTPS și hostul din lista de mediu și îl expune proprietarului comenzii. Configurează `notifyUrl` și `redirectUrl` separat. Redirectul citește comanda EPS, indiferent de mesajul prezentat în query string.
- Pe IPN, verifică semnătura JWT RS512, cheia publică de încredere și hash-ul SHA-512 al corpului brut conform ghidului. Păstrează corpul original până la verificare. Rezolvă POS-ul din încercarea salvată și validează-l dacă răspunsul îl include. Potrivește ID-ul extern, `ntpID` prin asociere condițională, suma, moneda și furnizorul. Ghidul are exemple diferite pentru schema antetului de autentificare, deci confirmă forma exactă folosind un IPN semnat în sandbox. ACK-ul valid `200 {"errorCode":0}` se trimite după salvarea inbox-ului deduplicat, inclusiv pentru duplicate valide.
- Conform ghidului v2 curent, codul `3` indică autorizare, `5` capturare și `8` rambursare. Tabelul de mapare stă în adaptor. Confirmă pentru POS-ul contractat tranzițiile și modul de capturare efectiv. Emiterea pornește numai la capturare confirmată. Semnalele autentice duplicate sau în ordine inversă nu retrogradează stări. Orice contradicție financiară intră la reconciliere.
- Marchează durabil intrarea în faza de transmitere înainte de apel. Un alt worker vede marcajul chiar după expirarea lease-ului și trece la reconciliere. Timeout după transmitere, răspuns 5xx, IPN lipsă sau oprirea workerului în timpul apelului înseamnă rezultat ambiguu. Când ai `ntpID`, consultă `/operation/status` cu `posID`, `ntpID` și `orderID`, cu backoff, jitter și buget per merchant. La inițiere ambiguă fără `ntpID`, așteaptă IPN verificat sau o metodă de consultare și reconciliere confirmată de merchant. Păstrează o singură încercare activă și oferă retry fanului după un rezultat terminal fără capturare și revalidarea hold-ului.
- Tranzacția de capturare converge în două direcții. O rezervare eligibilă devine `SOLD`, iar tranzacția scrie `OrderCaptured` în outbox. O alocare eliberată produce `CAPTURED_AFTER_EXPIRY` și un `RefundIntent` integral unic, legat de captură și motiv. Suma și moneda sunt verificate și auditate. Excepțiile repetate sau sumele diferite rămân vizibile pentru suport și financiar.
- Pentru NETOPIA, `/operation/credit` primește `ntpID` și sumă conform ghidului. Folosește un lease și un marcaj durabil de transmitere pe intenția internă. Un timeout după transmitere lasă `REFUND_UNKNOWN`. Reconciliază rezultatul înainte de repetarea operației. Stabilește pentru POS cum verifici rambursări totale și parțiale. Clientul vede „Rambursare în curs” sau starea confirmată. Comunică termenul bancar aplicabil numai după verificarea operațională.

[Ghid NETOPIA v2, autentificare, checkout, IPN, operațiuni și statusuri](https://doc.netopia-payments.com/)

### 4.5 Emitere, outbox, SQS și notificări

- Orice eveniment critic se persistă în aceeași tranzacție cu efectul de business. DynamoDB Streams declanșează relay-ul; un sweeper caută evenimente rămase `PENDING` după o întrerupere. Un crash după publicare poate repeta mesajul. Păstrează același `messageId` la replay și deduplică la consum în același boundary cu schimbarea de stare.
- Ticket worker emite cel mult un bilet per `orderId + lineId + unitIndex` prin scriere condițională. Pentru comenzi mari procesează unitățile în batch-uri mărginite. Comanda devine `TICKETS_READY` după emiterea tuturor unităților. Biletele necesită separat acțiunile configurate de organizator. E-mailul pornește separat, iar reluarea reutilizează aceleași unități.
- Pentru SQS Standard folosește partial batch response, visibility timeout dimensionat în raport cu timeout-ul Lambda și batching-ul, max receive configurat, DLQ și alarme pe vechimea celui mai vechi mesaj. Replay-ul DLQ reproduce aceeași dedupe key. Pentru e-mail, furnizorul poate confirma primele încercări cu întârziere; efectul invariabil este unicitatea biletelor, iar riscul de mesaj repetat este urmărit separat prin ledger-ul de livrare.

[DynamoDB Streams](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Streams.html) · [AWS Lambda și SQS](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html)

### 4.6 Cont, comenzi și accesul cumpărătorului

- Contul cumpărătorului folosește înregistrarea și verificarea adresei prin adaptorul de identitate. La callback verifică `state`, `nonce`, PKCE, emitentul și audiența, apoi rotește sesiunea și păstrează continuarea internă aprobată. Rezolvă `customerId` după `issuer + subject` al sesiunii verificate și asociază comanda cu acel ID când checkout-ul este autentificat. Pagina „Contul meu” are liste separate „Comenzile mele” și „Biletele mele”. O comandă dă acces și la plată sau rambursare. Un bilet primit prin invitație apare fără detaliile comenzii sursă.
- Checkout-ul ca vizitator leagă comanda de dovada server-side a cumpărătorului și păstrează adresa destinatarului pentru confirmare. Revenirea pe același browser folosește sesiunea existentă. Dacă sesiunea lipsește, mesajul de recuperare oferă acces restrâns la comanda respectivă. După autentificare, fanul poate adăuga explicit comanda în cont dacă deține dovada de cumpărător și contul are adresa verificată corespunzătoare. Un singur cont poate revendica o comandă; retry-ul aceluiași cont întoarce legătura deja existentă.
- Linkurile deschid un shell static la `/order-access/`, `/ticket-access/` sau `/ticket-invitation/`, cu dovada în fragmentul URL. Deschiderea paginii este inertă. Clientul citește și curăță fragmentul, iar o acțiune explicită face POST. Dacă urmează autentificarea, salvează intenția cu un identificator server-side temporar. Efectul consumă tokenul în aceeași tranzacție cu revendicarea sau emiterea grantului și rotește sesiunea. Protejează tokenurile de loguri, analytics, referrer și redirecturi către alte origini.

### 4.7 Participanți, check-in și bilet

O comandă de patru locuri produce patru bilete distincte. Cumpărătorul vede progresul pentru fiecare. Participantul invitat vede numai biletul repartizat lui. Modelul trebuie să permită cumpărătorului să gestioneze grupa și să împiedice publicarea accidentală a datelor sau accesului celorlalți.

| Dimensiune | Stări și efect |
|---|---|
| Atribuire | `PENDING`, `INVITED`, `ASSIGNED`. Pentru un bilet la purtător, atribuirea rămâne opțională. Politica evenimentului decide câmpurile și termenul |
| Check-in online | `NOT_REQUIRED`, `REQUIRED`, `COMPLETED`. Completează pașii înainte de intrare. Disponibilitatea formularului și cerințele provin din politica publicată |
| Acces | `ACTION_REQUIRED`, `READY`, `CHECKED_IN`, `VOID`. Numai `READY` expune credentialul activ. `CHECKED_IN` înseamnă scanare la poartă |

```mermaid
flowchart LR
  C["Comandă capturată"] --> T["Emite câte un bilet pentru fiecare unitate"]
  T --> R{"Ce cere evenimentul?"}
  R -->|"Fără atribuire sau check-in"| QR["Bilet pregătit · QR și PDF"]
  R -->|"Date participant"| A["Cumpărătorul înscrie persoana"]
  R -->|"Invitație"| I["Trimite e-mail · participantul acceptă și completează"]
  A --> V{"Mai e necesar check-in online?"}
  I --> V
  R -->|"Doar check-in online"| V
  V -->|"Da"| N["Completează check-in online"]
  V -->|"Nu"| QR
  N --> QR
  QR --> S["Scanare unică la poartă"]
```

1. Cumpărătorul poate înscrie participantul direct, cu nume și câmpurile minime ale evenimentului, sau poate invita prin e-mail. Validează câmpurile după schema publicată și limitează datele la scopul evenimentului. Creatorul invitației vede starea și o poate revoca dacă este încă neacceptată. Destinatarul dovedește accesul prin link, completează propriile date când e necesar și vede doar biletul lui. Invitațiile neacceptate expiră. Reemiterea revocă dovada anterioară. Un participant cu bilet deja atribuit poate cere un link nou de acces la propriul bilet, folosind adresa asociată și referința biletului.
2. Folosește versiunea biletului și precondiții pentru atribuiri, acceptare și revocare. Dacă două persoane încearcă aceeași atribuire, acceptă una și trimite celeilalte starea actualizată. Politica publicată guvernează modificarea după check-in, termen sau scanare. Schimbarea autorizată a deținătorului invalidează credentialul precedent. Cumpărătorul poate afișa QR pentru biletele din grup pe care le gestionează conform politicii. Un invitat cu acces separat are controlul asupra propriului bilet.
3. Autorizează detaliul, QR-ul și descărcarea la fiecare cerere. S3 păstrează documentul privat sub cheie versionată. Emite URL-ul de acces cu durată mică, de exemplu 60 de secunde, după verificarea rolului și stării. PDF-ul deja salvat rămâne supus verificării la poartă. QR-ul conține un credential opac versionat, fără date personale, validat contra stării autoritative.
4. Validarea porții verifică întâi operatorul și evenimentul, apoi trece condițional `READY → CHECKED_IN`. Retry-ul cu același ID returnează rezultatul aceleiași scanări. O scanare concurentă cu alt ID primește starea deja utilizată. Revocarea trece biletul în `VOID` și invalidează credentialul. Modul offline necesită un protocol separat de sincronizare.

### 4.8 E-mailuri tranzacționale

| Mesaj | Moment și destinatar |
|---|---|
| Verificarea contului | Adaptorul de identitate trimite verificarea la adresa înscrisă |
| Confirmarea comenzii și recuperare | Commerce pornește confirmarea la capturare și linkul de revenire pentru cumpărător. Cererile expirate pot genera un link nou |
| Invitația participantului | Fulfillment publică invitația pentru titularul slotului. Mesajul deschide numai acel bilet |
| Bilete disponibile sau acțiune necesară | Trimite cumpărătorului acces la listă și instrucțiunea următoare, de exemplu atribuirea sau check-in-ul. Titularul invitat primește starea biletului lui când devine pregătit |
| Actualizare de rambursare | Trimite cumpărătorului starea de refund relevantă, legată de comanda EPS |

Emite notificările prin outbox și coada de mail. Cheia de deduplicare include tipul mesajului, resursa, destinatarul și versiunea evenimentului. O retrimitere explicită are propria cheie și cooldown. Separă `QUEUED`, `SENT`, `DELIVERED`, `BOUNCED`, `FAILED` și păstrează `DELIVERED` pentru confirmarea furnizorului. Lasă biletul accesibil dacă mesajul întârzie. O adresă greșită se schimbă doar după verificarea cumpărătorului prin fluxul autorizat de suport. Configurează domeniul de trimitere și evenimentele de livrare prin adaptor, iar pentru test folosește Mailpit sau un inbox de captură.

## 5. Securitate și operare

| Suprafață | Cerință de implementare și probă |
|---|---|
| Sesiune fan | Cookie `__Host-eps_session`, opac, `Secure; HttpOnly; SameSite=Lax; Path=/`, termen și rotație pe server. Leagă permisul, hold-ul și accesul la comenzi de handlerul sesiunii. Validează originile și un mecanism CSRF pentru mutațiile autentificate. IPN se autentifică prin semnătura PSP |
| Revenire și invitații | Token aleator puternic cu scop exact de comandă, invitație sau bilet, hash în DB, termen, revocare și consum controlat prin POST după confirmarea fanului. Folosește `Referrer-Policy: no-referrer`, `Cache-Control: no-store` și redactare de tokenuri. Răspunsul pentru solicitări publice rămâne generic |
| Izolarea rolurilor de fan | Cumpărătorul gestionează comanda și atribuirea. Participantul accesează doar biletul lui. Tokenurile sunt limitate la o resursă. Un identificator opac sau adresa cunoscută servesc ca referințe, iar autorizația derivă din sesiunea verificată |
| Personal și tenant | OIDC cu Authorization Code și PKCE, issuer/audience/expiry verificate, MFA pentru operatori, RBAC pe tenant și separare roluri de suport, vânzare, financiar și scanare. Test de acces cross-tenant pentru fiecare resursă și fiecare listă. Rambursările manuale au actor, motiv și audit |
| Boți și spam | WAF cu reguli gestionate, limitări pe rută, challenge adaptiv, rate-limit per sesiune și alți indicatori, limite de cumpărare per vânzare și monitorizarea blocărilor incorecte. Un IP poate deservi mulți fani. Aplică semnale combinate și tratează NAT-uri, rețele mobile și accesibilitatea challenge-ului |
| Semnale și preț | Clientul poate trimite o intenție și ultima versiune afișată. Serverul verifică stocul, valuta, taxele, proprietarul, tranziția și permisiunea înaintea fiecărei scrieri. Citește capturile validate server-to-server. Controlează hosturile pentru redirect și conținutul publicat de organizatori |
| Date și secrete | Date minime, criptare în transport și la stocare, permisiuni IAM per funcție și resursă, rotație, retenție pe tip de date. Redactează PII, sesiuni, URL-uri PSP, tokenuri și payload-uri din loguri și analytics. Stable correlation ID fără PII pentru suport |
| Frontend | CSP pe origini aprobate, escaped content, `frame-ancestors` configurat, referințe despre comandă fără cache CDN sau service worker. Totaluri și coduri de status din API chiar dacă interfața afișează optimist pașii |
| Date de card și onboarding | Browserul introduce datele cardului în pagina găzduită. EPS păstrează referințe și statusuri de plată. Confirmă cerințele PCI și datele minimale cu echipa merchant. Validează modelul de contractare, fiscalizare și decontare per organizator înainte de a extinde vânzările comerciale |

Pentru automatizări abuzive, înregistrează blocările, verificările și trecerile legitime fără identificatori de mare cardinalitate în metrici. Testează în mediul dedicat un mix sintetic de trafic, taburi multiple, retry, rafale la deschidere și sesiuni invalide. Izolează și rate-limitează calea de join. Controlează costul provocărilor și monitorizează rata de conversie a fanilor. Protecția combină edge-ul, sesiunea, rezervarea și plata.

[AWS WAF și REST API](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-control-access-aws-waf.html) · [PCI SSC despre checkout găzduit](https://www.pcisecuritystandards.org/faqs/1588/)

### Observabilitate și intervenție

- Folosește loguri structurate, trace ID de la edge până la PSP și outbox, plus metrici pe stări și tranziții. Include `saleId` și `provider` doar unde cardinalitatea permite. În panoul operatorului afișează ținta de admitere, ritmul real, cohorta, alocările, checkout-ul, comenzile în verificare și vechimea lor.
- Alarme pentru API 5xx/429, latență p95, throttling Dynamo/Lambda, cache indisponibil sau proiecție veche, flux IPN blocat și backlog PSP, outbox, ticket și DLQ. Reconcilierea periodică verifică sume, monede și diferențele dintre capturi, bilete și rambursări.
- Runbook obligatoriu pentru cota epuizată, plata degradată, pierderea Valkey, DLQ, refund ambiguu și recuperare DB. Operatorul poate opri admiterile fără să întrerupă confirmările. Reia gradual după ce semnalele sunt sănătoase și nu există alarme financiare nerezolvate.

### Failover și recuperare

| Incident | Răspuns și verificare |
|---|---|
| NETOPIA încetinește sau returnează erori | Scade rata și păstrează starea comenzilor. Separă limitele apelurilor la `start` și `status`. Confirmările verificate continuă. După revenire, reconcilierea și emiterea golesc backlogul, apoi admiterile cresc |
| Valkey lipsește | Intrarea în coadă rămâne durabilă în limita capacității de join. Intrările existente se păstrează. Oprește admiterea și estimările. Restul checkout-ului folosește datele autoritative. Reconstruiește și verifică proiecția din DynamoDB |
| Worker sau broker blocat | Outbox-ul supraviețuiește și sweeper-ul reia publicarea. Procesează după aceleași chei de idempotență. Pune pe pauză admiterile dacă vechimea backlogului depășește pragul |
| Pierdere de regiune sau DB indisponibilă | Edge servește starea de pauză. Oprește mutațiile financiare și de stoc dacă autoritatea nu poate fi verificată. Recuperează într-o singură regiune cu scriitor autorizat, verifică excluderea scriitorului vechi, reconcilierea cu merchant-ul, egalitatea inventarului și evenimentele pending, apoi reia treptat |

Activează DynamoDB PITR și backup conform profilului de producție. Verifică efectiv restore, replay și redeschiderea controlată. În prima livrare, checkout-ul are un singur scriitor regional. O replică regională adăugată ulterior cere un exercițiu de recuperare și reconciliere. Replicarea între regiuni și schimbarea DNS nu oferă singure atomicitatea tranzacțiilor de stoc.

[DynamoDB Global Tables](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html)

## 6. Simulatoare și testare

### Matrice de medii

| Mediu | Ce rulează |
|---|---|
| Local | HTTP Node pentru același OpenAPI, seed de festivaluri și mail sink, ceas controlabil. Adaptoarele `memory` permit testele unitare. Testele de concurență și persistență rulează și pe adaptorul real în mediu dedicat |
| Staging și load | Terraform cu topologie și cote relevante pentru producție. Adaptor PSP simulator ca serviciu izolat, fixture-uri și scenarii controlate. SES sandbox sau captură de test pentru e-mail. Fără date de cumpărător reale |
| Sandbox NETOPIA | Smoke cu volum mic pentru flow găzduit, IPN semnat, status, refuz, anulare și credit dacă este disponibil în contract. Verifică exact endpointul, semnăturile și statusurile folosite. Cotele și latența sandbox nu dimensionează producția |
| Producție | Merchant aprobat, deploy din profil live, HTTPS și alarme. Configurația de start refuză adaptorul mock și fixture-urile în acest profil |

Simulatorul implementează același `PaymentGateway`. Poate genera notificări pe calea de integrare folosind chei exclusiv de test. Scenariile se aleg prin fixture-uri de server, cu controale disponibile numai în mediul izolat. Include confirmare imediată, refuz, autorizare fără capturare, timeout după inițiere, IPN întârziat, lipsă IPN, duplicate, ordine inversă, 429, 5xx, sumă greșită, capturare după expirare și răspuns pierdut la refund. Folosește profile distincte pentru stări normale și incidente reproductibile.

### Niveluri și acceptare

- **Unit** — modele și politici DDD. Testează bani în unități minore, deadline-uri UTC, limitele de grup și buget, tranziții financiare, alegerea ratei și cazul fără ofertă.
- **Port contracts** — pentru adaptoarele folosite, verifică tranzacția de inventar, dedupe durabil, lease și fencing, redelivery, client PSP, mailer și codec-ul de semnătură. Același scenariu trece pe store local și pe DynamoDB acolo unde garanțiile sunt relevante.
- **Integrare și E2E pentru cumpărare** — publicare → catalog sau Sheii → permis → hold → checkout → IPN → emitere. Adaugă ultima unitate cumpărată în paralel, refresh și browser return înaintea IPN, IPN înaintea browserului, hold expirat, acces cross-tenant, refund ambiguu, restart, redrive și adoptarea unui cache nou.
- **Integrare și E2E după cumpărare** — recuperează comanda guest din inboxul de test, atașeaz-o explicit la contul verificat și atribuie bilete direct și prin invitații. Testează linkuri expirate, vizitate fără confirmare, revocate și refolosite concurent. Verifică izolarea cumpărător–participant, e-mail întârziat, retrimitere cu cooldown, deschiderea QR și PDF, check-in online urmat de două scanări concurente și invalidarea biletului.
- **Load și chaos** — k6 în staging dedicat, din mai multe generatoare dacă un generator atinge propriile limite. Nivelează datele și izolează costurile. Încarcă 100.000 sesiuni noi în 10 minute, profil normal și burst, cu polling simultan și trafic automat sintetic. Rulează apoi profilul de ritm susținut, injectează latență și timeout în PSP, întrerupe Valkey și repornește workeri. Înregistrează seed-ul, graficul de arrival, configurația și logurile.

| Criteriu inițial de acceptare | Măsurare |
|---|---|
| 100.000 sesiuni distincte în 10 minute | Cardinalitate a intrărilor durabile în test. Numără separat challenge-uri, duplicate, reluări, erori și admiterea efectivă |
| Join p95 ≤ 750 ms și 5xx < 0,5% în profilul validat | Măsoară de la generatoare și publică distribuția. Separă trafic eligibil de blocări explicite |
| Zero depășiri de stoc și zero bilete dublate în scenariile automate | Reconciliere la final pe toate unitățile, plus teste în momentul ultimului bilet |
| Traseu complet, acces controlat la bilet | Patru unități cumpărate direct, o comandă revendicată, cel puțin o înscriere directă și o invitație acceptată. Un participant vede doar biletul său. Check-in-ul online îl pregătește, iar o singură scanare trece |
| Zero retry financiar orb | Workerul și UI păstrează aceeași încercare în stări incerte, iar testul injectează crash după trimiterea apelului |
| Cazurile întârziate ajung la stare explicabilă | Înregistrează p50/p95 până la clarificare de la semnalul PSP, procentul fără suport, erorile și alertele. Fixează pragul final după smoke și test |
| Date validate pentru failover | Demonstrează refacerea proiecției, replay după întrerupere, reconcilierea inventarului și revenirea graduală a admiterii. Stabilește RTO/RPO pe baza exercițiilor |

Aceste valori sunt criterii de proiect, cu debitul PSP și cotele de producție de validat. Un rezultat obținut cu simulatorul măsoară platforma EPS la profilul testat. Documentează separat comportamentul adaptorului și al procesatorului real.

## 7. Ordinea implementării pentru agent

1. **Contracte și schelet.** Inițializează workspace-ul, TypeScript strict, reguli de dependență și OpenAPI. Modelează agregatele, tabelele de tranziții și cazurile de acceptare. Pune seed-ul și simulatorul local. Scrie test de contract pentru fiecare invarianță critică înainte de integrare.
2. **Traseu vertical funcțional.** Livrează catalogul, pagina de eveniment și Sheii ca punct de intrare suplimentar. Implementează checkout-ul simulat, contul și recuperarea unei comenzi, atribuirea biletelor, notificările și accesul la bilet. Demonstrează plata întârziată, capturarea după eliberarea stocului și traseul unei invitații până la intrare.
3. **Persistență AWS și infrastructură.** Implementează DynamoDB, Valkey, SQS, SES și transporturile. Creează Terraform și CI. Rulează contractele pe staging. Integrează suitele de securitate, telemetria, alertele și replay.
4. **Coadă și operare.** Adaugă admitere graduală, testul de vârf, panoul EPS și pauza operatorului. Adaugă separarea pe roluri, audit și măsurătorile de conversie și suport.
5. **NETOPIA și pilot.** Validează exact POS-ul, semnarea IPN, redirectul, statusurile și rambursarea. Rulează recovery drill, burn-in și lansare pilot cu un organizator extern. Deschide producția după confirmarea proceselor operaționale și a criteriilor de acceptare.

Recomandarea pentru șase luni este să livrezi traseul și fundația în lunile 1–2, să treci la vânzare pilot, coadă și integrarea live în lunile 3–4, apoi să deschizi portalul și să îmbunătățești operarea în lunile 5–6. Nucleul echipei include un lead backend/platformă, ingineri backend și frontend, product designer, QA/performance și suport/financiar pentru pilot. Resursele de platformă și securitate pot fi partajate la început.

### Definiția livrabilului implementat

Repo-ul trebuie să poată fi pornit local cu seed și simulator, să conțină comenzi documentate pentru build/test/deploy, scheme OpenAPI și evenimente, module Terraform cu variabile și IAM, teste de contract, rapoarte de load și runbook-uri. Demonstrează portabilitatea înlocuind un adaptor de cache sau de e-mail într-un profil de test și rulând același flux end-to-end. Pentru stoc și plăți, rulează suitele de contract pe implementări distincte înainte de o migrare.
