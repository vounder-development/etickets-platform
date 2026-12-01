# Test de capacitate EPS

Scriptul k6 măsoară emiterea sesiunilor și intrarea în coadă. Pentru fiecare sosire deschide o sesiune nouă, trimite cererea cu cookie și CSRF și primește starea din API.

## Verificare locală

Pornește simulatorul local cu `pnpm start:local` înainte de test.

```sh
k6 run tests/load/queue.js
```

Profilul implicit trimite trei sesiuni la `http://localhost:3000`, pentru evenimentul fictiv `tideline`. Pentru alt port local setează `EPS_LOAD_TARGET`.

Cu simulatorul de coadă pornit pe portul 3003, profilul `local-burst` verifică 500 de înscrieri din 25 de clienți simultani. Profilul rulează exclusiv pe loopback.

```sh
EPS_LOAD_TARGET=http://localhost:3003 EPS_LOAD_PROFILE=local-burst EPS_LOAD_RUN_ID=local-burst-01 k6 run tests/load/queue.js
```

## Staging dedicat

Folosește un hostname EPS dedicat care începe cu `staging.` sau `eps-staging.` și un eveniment sintetic cu ID care începe cu `load-`. API-ul confirmă, pe `GET /v1/events/{eventId}`, starea deschisă a evenimentului și antetul `X-EPS-Load-Environment: aws-staging`. Configurează antetul în runtime-ul dedicat de staging. Cererile rămân pe originea HTTPS verificată. Un challenge se raportează ca atare și sesiunea se oprește.

Creează un eveniment proaspăt pentru fiecare rulare și folosește ID-ul acelui eveniment. Pregătește mediul dedicat cu PSP simulator, dependențe și cote pentru profilul testat.

```sh
mkdir -p .build/load
export EPS_LOAD_TARGET=https://eps-staging.example.com
export EPS_LOAD_EVENT=load-opening-normal
export EPS_LOAD_RUN_ID=opening-normal-01
k6 run tests/load/queue.js
EPS_LOAD_PROFILE=normal k6 run --summary-export=.build/load/normal.json tests/load/queue.js

export EPS_LOAD_EVENT=load-opening-burst
export EPS_LOAD_RUN_ID=opening-burst-01
EPS_LOAD_PROFILE=burst k6 run --summary-export=.build/load/burst.json tests/load/queue.js
```

- `normal` programează 10.000 de sosiri pe minut timp de zece minute. `burst` programează 50.000 în primul minut și încă 50.000 distribuite în următoarele nouă minute. [Documentația k6 pentru rate de sosire](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/constant-arrival-rate/)
- 1% dintre sesiunile acceptate repetă o singură dată aceeași cerere de join cu aceeași cheie. Un alt 1% poate verifica de cel mult două ori coada, cu interval variabil și respectarea intervalului comunicat de server.
- Pragurile verifică 100.000 de înscrieri acceptate, p95 ≤ 750 ms pentru join-urile acceptate, sub 0,5% răspunsuri 5xx pe join și zero iterații omise. Raportul separă sesiunile noi, admiterile observate, duplicatele, polling-ul, challenge-urile, blocările, limitările și erorile. Dacă generatorul atinge propriile limite, folosește generatoare coordonate și verifică pragurile pe rezultatul agregat.
- Compară `eps_join_accepted` cu numărul distinct de înscrieri autoritative pentru vânzarea testată și verifică duplicatele în stocarea durabilă. Salvează rapoartele, orele, seed-ul, distribuția sosirilor, configurația și logurile din staging.
