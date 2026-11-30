# Operarea EPS

## Verificare după deploy

`make deploy` verifică paginile statice, filtrarea catalogului și cererea Sheii prin CloudFront, apoi confirmă răspunsul 403 de la originile S3 și Lambda. Pentru o eroare, citește ultimul rezultat al planului și statusul distribuției. Verifică răspunsurile `Content-Security-Policy` și `Cache-Control` și consola din browser.

Pentru erori de catalog, caută `correlationId` din răspuns în grupul CloudWatch `/aws/lambda/eps-prod-catalog`. Verifică versiunea aliasului `live` și permisiunile de citire pe partițiile publice ale tabelei. Un `200` cu lista goală este așteptat înaintea primei publicări. Un `403` de la Function URL fără semnătură este așteptat. [Accesul CloudFront la funcții Lambda](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)

Pentru erori la cont, caută `correlationId` în `/aws/lambda/eps-prod-account`. Callbackul Cognito trebuie să coincidă cu originea HTTPS configurată pentru cont. Dacă distribuția CloudFront implicită este reconstruită, actualizează `account_public_origin` la noul hostname. Verificarea de deploy trece prin CloudFront și confirmă redirectul și protecția Function URL. Pentru livrarea e-mailurilor, verifică setările și limita expeditorului implicit Cognito. [Limitele Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html)

## Expirarea rezervărilor

EventBridge Scheduler invocă aliasul `live` al funcției `eps-prod-hold-expiry` în fiecare minut. Verifică execuțiile recente în `/aws/lambda/eps-prod-hold-expiry` și alarma CloudWatch `eps-prod-hold-expiry-errors`. Dacă lipsesc execuțiile, verifică programarea din grupul `eps-prod-hold-expiry`. Pentru erori DynamoDB, verifică starea `ACTIVE` a indexului `hold-due` și politica rolului workerului. Următoarea execuție preia rezervările expirate rămase în index.

## Recuperare și invitații

Programarea `access-mail-outbox` citește mesajele din outbox la fiecare minut. Workerul folosește coada `eps-prod-access-mail`, iar SES confirmă livrarea prin configurația cu același nume. Verifică alarma `eps-prod-access-mail-dlq`, coada DLQ și grupul CloudWatch `/aws/lambda/eps-prod-access-mail` dacă mesajele întârzie. Mesajele din coadă conțin identificatorul de livrare. Dovezile din linkuri și adresele destinatarilor nu se caută în loguri.

Corectează cauza înainte de redrive. O operație din outbox poate fi reîncercată cu același identificator. Dacă linkul a expirat sau destinatarul trebuie schimbat, folosește fluxul de recuperare sau o invitație nouă din comandă.

## Revenire la o versiune

Identifică ultimul commit verificat, inversează commitul defect printr-un revert care păstrează istoricul, împinge schimbarea în `main` și rulează `make deploy` local cu sesiunea `vounder-prod`. Terraform reinstalează documentele, funcția de rutare și pachetul Lambda ale build-ului. Păstrează modulul de persistență și tabela protejată când revii la o versiune de cod. Verifică rutele afectate după ce distribuția revine în starea `Deployed`.

## Acces la state

Backendul se verifică prin `make bootstrap`, cu sesiune SSO și acces KMS. Dacă o execuție raportează un lock, confirmă mai întâi că procesul proprietar s-a încheiat. Pentru starea coruptă, oprește execuțiile Terraform și identifică versiunea S3 imediat anterioară incidentului. Validează acea versiune înainte de restaurare și reia întâi cu un plan de inventariere. Resursele durabile de state au protecție la ștergere.
