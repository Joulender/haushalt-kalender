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

## Erinnerungen per Push (einmalig)

Der Server schickt zur Uhrzeit eine leere Push-Nachricht; was angezeigt wird, steht nur auf dem Gerät.

1. Schlüsselpaar erzeugen (auf einem Computer mit Node): `npx web-push generate-vapid-keys`
2. **Edge Functions → Secrets**: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (aus Schritt 1), `VAPID_SUBJECT` (z. B. `https://joulender.github.io`), `CRON_SECRET` (eine lange Zufallszeichenfolge).
3. Funktion bereitstellen, ohne JWT-Prüfung: `supabase functions deploy push --no-verify-jwt`
4. **Database → Extensions**: `pg_cron` und `pg_net` einschalten. Dann im SQL Editor (Projekt-Adresse und CRON_SECRET einsetzen):

```sql
select cron.schedule('hk-push', '* * * * *', $$
  select net.http_post(
    url := 'https://DEIN-PROJEKT.supabase.co/functions/v1/push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'DEIN-CRON-SECRET'),
    body := '{}'::jsonb)
$$);
```

5. Den öffentlichen Schlüssel aus Schritt 1 in `config.js` bei `vapid` eintragen.
