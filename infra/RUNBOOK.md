# Operarea frontendului EPS

## Verificare după deploy

`make deploy` verifică pagina principală, catalogul, răspunsul 404 pentru o rută inexistentă și răspunsul 403 de la originea S3. Pentru o eroare, citește ultimul rezultat al planului și statusul distribuției configurate în Terraform. Verifică răspunsurile `Content-Security-Policy` și `Cache-Control` și încarcă pagina într-un browser cu consola deschisă.

## Revenire la o versiune

Identifică ultimul commit verificat, inversează commitul defect printr-un revert care păstrează istoricul, împinge schimbarea în `main` și rulează `make deploy` local cu sesiunea `vounder-prod`. Terraform reinstalează documentele și funcția de rutare care aparțin build-ului. Verifică rutele afectate după ce distribuția revine în starea `Deployed`.

## Acces la state

Backendul se verifică prin `make bootstrap`, cu sesiune SSO și acces KMS. Dacă o execuție raportează un lock, confirmă mai întâi că procesul proprietar s-a încheiat. Pentru starea coruptă, oprește execuțiile Terraform și identifică versiunea S3 imediat anterioară incidentului. Validează acea versiune înainte de restaurare și reia întâi cu un plan de inventariere. Resursele durabile de state au protecție la ștergere.
