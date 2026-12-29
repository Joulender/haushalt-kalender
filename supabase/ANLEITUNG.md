# Supabase einrichten (einmalig, ca. 15 Minuten)

Alles passiert im Supabase-Dashboard deines Projekts (Region Frankfurt).
Geheime Werte tippst nur du ein. Den geheimen Schlüssel (secret / service_role) brauchst du nirgends einzutragen.

## 1. Datenbank anlegen

1. Links **SQL Editor** → **New query**.
2. Den kompletten Inhalt von `supabase/schema.sql` einfügen → **Run**.
3. Es sollte „Success. No rows returned“ kommen. Die Datei lässt sich gefahrlos ein zweites Mal ausführen.

## 2. Server-Funktion „account“ anlegen

1. Links **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name: `account` (genau so, klein geschrieben).
3. Den Beispielcode löschen und den kompletten Inhalt von `supabase/functions/account/index.ts` einfügen → **Deploy**.
4. In den Einstellungen der Funktion **JWT-Prüfung ausschalten** („Verify JWT“ / „Enforce JWT verification“ auf aus) → speichern.
   Die Funktion prüft Anmeldung und PIN selbst; mit eingeschalteter Prüfung könnte sich niemand neu anmelden.

## 3. Geheimnisse für die Funktion setzen

**Edge Functions** → **Secrets** → zwei Einträge hinzufügen:

| Name | Wert |
|---|---|
| `FAMILY_CODE` | Der Familien-Code, den man zum Anlegen eines Kontos braucht. Gib ihn nur deiner Familie. |
| `PIN_PEPPER` | Eine lange Zufallsfolge, z. B. 40 beliebige Zeichen. Danach **nie mehr ändern**, sonst passen alle PINs nicht mehr. |

In derselben Liste müssen schon `SUPABASE_URL`, `SUPABASE_ANON_KEY` und `SUPABASE_SERVICE_ROLE_KEY` stehen (legt Supabase selbst an). Fehlt einer, sag mir Bescheid.

## 4. Freie Registrierung abschalten

**Authentication** → **Sign In / Providers** (bzw. **Settings**) → **Allow new users to sign up** ausschalten → speichern.
Konten entstehen dann nur noch über die App mit Familien-Code.

## 5. App verbinden

1. **Project Settings** → **API Keys**: den **Publishable key** kopieren (beginnt mit `sb_publishable_`).
2. **Project Settings** → **Data API**: die **Project URL** kopieren (`https://….supabase.co`).
3. In `config.js` eintragen:

```js
const SB_CFG = { url: 'https://DEIN-PROJEKT.supabase.co', key: 'sb_publishable_…' };
```

Der Publishable key darf öffentlich sein. Der Secret key gehört **nie** in diese Datei.

## 6. Danach

Sag mir Bescheid. Ich prüfe dann mit dir lokal gegen dein echtes Projekt (Konto anlegen, zweites Gerät, Einladung), und erst nach deinem Okay geht es online.

## Nachträgliche Änderungen (Migrationen)

Wer die Datenbank schon eingerichtet hat, spielt neue Änderungen einzeln ein: **SQL Editor** → **New query** → Inhalt der Datei einfügen → **Run**. Jede Datei lässt sich gefahrlos ein zweites Mal ausführen.

| Datei | Wofür |
|---|---|
| `supabase/migrations/2026-12-15_gruppen_e2e.sql` | Ende-zu-Ende-Verschlüsselung für Gruppen (ab hk-v64). Ohne sie läuft die App wie bisher, nur der Schalter „Ende-zu-Ende verschlüsseln“ erscheint nicht. |
| `supabase/migrations/2026-12-15b_gruppen_verlauf.sql` | Pro Mitglied einstellbar, ob es ältere Beiträge sieht (ab hk-v69). Nach der Migration darüber einspielen. Ohne sie sehen neue Mitglieder wie bisher alles. |
| `supabase/migrations/2026-12-15c_push.sql` | Erinnerungen bei geschlossener App (ab hk-v71). Danach die Schritte unter „Erinnerungen per Push“. Ohne sie kommen Erinnerungen nur bei offener App. |
| `supabase/migrations/2026-12-15d_indizes_und_rechte.sql` | 9 fehlende Indizes (schneller bei vielen Gruppen und Einträgen) und `g_files_gone` nur noch für Gruppenmitglieder. **Nach** der Gruppen-E2E-Datei einspielen. |
| `supabase/migrations/2026-12-15e_geraete.sql` | Übersicht „Angemeldete Geräte“ mit Abmelden einzelner Geräte (ab hk-v72). Nach den Dateien darüber einspielen. Ohne sie zeigt die App „auf dem Server noch nicht eingerichtet“. |
| `supabase/migrations/2026-12-27_sicherheit.sql` | Sicherheit (ab hk-v74): Abgemeldete Geräte verlieren den Zugriff sofort, Push nur an bekannte Dienste, Sperren gilt für Gruppen-Einladungen, Obergrenzen, Speicher pro Person. Nach allen Dateien darüber einspielen, danach die Funktionen `push` und `ics` neu bereitstellen (beide `--no-verify-jwt`). Ältere App-Versionen laufen damit weiter. |
| `supabase/migrations/2026-12-29_sicherheit_gruppen.sql` | Sicherheit für Gruppen (ab hk-v78). |
| `supabase/migrations/2026-12-29b_mcp.sql` | KI-Konnektor „Claude verbinden“ (ab hk-v80). Danach die Funktion `mcp` bereitstellen, siehe unten. Ohne sie zeigt die App „auf dem Server noch nicht eingerichtet“. |

Reihenfolge: genau wie in der Tabelle (die Buchstaben b, c, d, e im Dateinamen).

## Erinnerungen per Push (einmalig)

Der Server schickt zur Uhrzeit eine leere Push-Nachricht; was angezeigt wird, steht nur auf dem Gerät.

1. Schlüsselpaar erzeugen (auf einem Computer mit Node): `npx web-push generate-vapid-keys`
2. Schlüssel ablegen, im SQL Editor (Werte aus Schritt 1; das Cron-Geheimnis erzeugt die Datenbank selbst):
   `insert into push_cfg (vapid_public, vapid_private, cron_secret) values ('ÖFFENTLICH', 'PRIVAT', encode(extensions.gen_random_bytes(32), 'hex'));`
   Alternativ als **Edge Functions → Secrets** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `CRON_SECRET`; dann gelten die Secrets.
3. Funktion bereitstellen, ohne JWT-Prüfung: `supabase functions deploy push --no-verify-jwt`
4. **Database → Extensions**: `pg_cron` und `pg_net` einschalten. Dann im SQL Editor (Projekt-Adresse einsetzen):

```sql
select cron.schedule('hk-push', '* * * * *', $$
  select net.http_post(
    url := 'https://DEIN-PROJEKT.supabase.co/functions/v1/push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select cron_secret from public.push_cfg where id)),
    body := '{}'::jsonb)
$$);
```

5. Den öffentlichen Schlüssel aus Schritt 1 in `config.js` bei `vapid` eintragen.


## Server-Funktion `account`: erlaubte Adressen

Die Funktion antwortet Browsern nur noch, wenn die App von `https://joulender.github.io` (oder zum Testen von `localhost`) kommt. Zieht die App auf eine eigene Domain um, in **Edge Functions → Secrets** das Secret `ALLOWED_ORIGINS` anlegen, z. B. `https://nestplan.de,https://www.nestplan.de`, und die Funktion neu bereitstellen.

## Server-Funktion `ics`: Kalender-Abos

Für „Kalender abonnieren“ (ab hk-v72) holt die Funktion `supabase/functions/ics` den Kalender-Link ab, weil die App selbst aus Sicherheitsgründen keine fremden Server abfragt. Bereitstellen wie `account` (**Edge Functions → Deploy new function**, Name `ics`, Inhalt von `index.ts`). Sie braucht keine eigenen Secrets (`ALLOWED_ORIGINS` gilt auch hier), speichert nichts und nimmt nur Anfragen angemeldeter Konten an: nur `https`, keine IP-Adressen oder internen Namen, höchstens 3 MB, 10 Sekunden, 3 Weiterleitungen.

## Server-Funktion `mcp`: KI-Konnektor

Für „Claude verbinden“ (ab hk-v80). Erst die Migration `2026-12-29b_mcp.sql` einspielen, dann `supabase functions deploy mcp --no-verify-jwt`. Sie braucht keine eigenen Secrets.

- Claude kann nur eintragen (Werkzeug `add_entries`), nie lesen. Die Funktion verschlüsselt jeden Eintrag sofort mit dem öffentlichen Schlüssel der Verbindung; den privaten haben nur die Geräte des Kontos. Unverschlüsselt sieht ihn der Server nur für den Moment der Annahme, gespeichert oder mitgeschrieben wird er nicht.
- Anmeldung: Zugangsschlüssel aus der App im Kopf `Authorization: Bearer hkc_…` (oder `x-api-key`). In der Datenbank liegt nur sein SHA-256-Wert.
- Grenzen: 50 Einträge pro Aufruf, 200 am Tag, 300 nicht abgeholte.

## Echtzeit-Abgleich

Ab hk-v72 nutzt die App Supabase Realtime (Broadcast), nur für ein inhaltsloses „Klopfzeichen“: Ändert ein anderes Gerät oder ein Gruppenmitglied etwas, gleicht die App sofort ab statt beim nächsten Öffnen. Dafür muss nichts eingerichtet werden; Realtime ist im Gratis-Plan enthalten; ein Haushalt braucht davon nur einen winzigen Teil. Ist Realtime aus, läuft alles wie bisher.

## Automatische Tests

`npm install`, `npx playwright install chromium`, dann `npm test`. Die Tests laufen ohne Konto und schicken nichts an Supabase. Bei jedem Pull Request laufen sie auch automatisch auf GitHub (Reiter „Actions“).
