'use strict';
// Eigener Server für Konten, Abgleich und Einladungen (Supabase).
// Trag hier die Projekt-URL und den „Publishable key“ ein (Supabase → Project Settings → API Keys).
// Beides ist für die App gedacht und darf öffentlich sein. Den geheimen Schlüssel (secret / service_role) nie hier eintragen.
// Bleiben beide Felder leer, läuft die App wie bisher ohne Konten.
const SB_CFG = {
  url: 'https://tmmwlbpbymqhikdrninu.supabase.co',
  key: 'sb_publishable_4tDkDbNNQf9APJTjzdWITQ_e2fnSXjC',
  // Öffentlicher VAPID-Schlüssel für Erinnerungen per Push (darf öffentlich sein). Leer: Erinnerungen nur bei offener App.
  vapid: 'BD13stED_BQKV1sGS4PHVXfsGp2GMILVAWDla2Miazy9_AO1UVQlL8iTusvMPk5bF6ieCIJuZh6KZheKKAwjZvQ',
};

