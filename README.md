# Panou admin grupuri WhatsApp

- `schema.sql` – ruleaza-l in Supabase > SQL Editor
- `backend/` – bot Baileys + API (Railway / Render plan platit / VPS). Variabile: vezi `.env.example`
- `frontend/` – site static pentru Vercel (Root Directory: `frontend`). Editeaza `config.js` cu URL-ul backend-ului

## Pasi
1. Ruleaza `schema.sql` in Supabase.
2. Backend: urca `backend/` pe GitHub, deploy pe Railway, seteaza `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `FRONTEND_ORIGIN`.
3. Pune URL-ul Railway in `frontend/config.js`, urca pe GitHub si importa in Vercel.
4. Seteaza `FRONTEND_ORIGIN` in Railway la URL-ul Vercel.

## Comenzi in grup
`/ban @persoana 10` · `/ban 40712345678 10` · raspuns la mesaj: `/ban 10` · `/ban nume 10`
Contul conectat trebuie sa fie admin. Comanda o pot da contul tau si ceilalti admini.
