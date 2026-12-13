# Invoice app

Static, mobile-first invoice generator. Google sign-in, Firestore storage with offline cache, PDF share.

## 1. Firebase (free Spark plan, no card)
1. console.firebase.google.com > Add project (turn Analytics off).
2. Build > Authentication > Get started > Sign-in method > enable **Google**.
3. Build > Firestore Database > Create database (production mode, any region).
4. Project settings > Your apps > Web (`</>`) > register. Copy the config into `firebase-config.js`.
5. Authentication > Settings > Authorized domains > add `<your-github-username>.github.io`.

## 2. Lock the data to one user
1. Deploy once (step 3), open the site, sign in with Google.
2. Authentication > Users > copy the **User UID**.
3. Firestore > Rules > paste `firestore.rules`, replace `PASTE_ALLOWED_UID` with that UID, Publish.

Until you do this the database is closed (default deny), so nothing leaks in between.

## 3. Host on GitHub Pages (personal account)
```
cd invoice-app
git init -b main
git config user.name  "Your Personal Name"      # use personal identity, not work
git config user.email "you@personal-email.com"
git add . && git commit -m "Invoice app"
git remote add origin git@github.com:<username>/invoices.git
git push -u origin main
```
Repo Settings > Pages > Deploy from branch > `main` / root. URL: `https://<username>.github.io/invoices/`

## 4. On the phone
Open the URL, sign in, then Share > **Add to Home Screen** (iPhone) or menu > **Install app** (Android).

Back up from Settings > Export backup (JSON) now and then.
