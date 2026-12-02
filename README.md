# MeTube (template)

Your own YouTube-style web app that works as an iPhone/Android home-screen app: a feed of the channels you pick, search, a ranked book shelf, and a Library that remembers what you watched and where you stopped. Videos play in YouTube's embedded player; nothing is downloaded. No API keys, no dependencies (Node 20+).

## 1. Make it yours
- `config.json` — `channels` (name; optionally pin `channelId` to skip the lookup) and `mustWatch` (video titles to pin; optionally `videoId`). Feeds are YouTube's public RSS, Shorts excluded.
- `books.json` — your books with `tier` (S/A/B/C), `recommended`, optional `note` and `url`. Covers are fetched automatically from Open Library / Google Books. `order` is the "read in this order" row.
- Replace the example entries; these files ship with placeholders only.

## 2. Run locally
```sh
node server.js
```
Open the printed `http://localhost:3000`. Other devices on the same Wi-Fi can use the printed LAN address (plain `http`). To add a password locally: `METUBE_PIN=yourpassword SESSION_SECRET=anylongrandomstring node server.js`. Feeds refresh daily at `refreshHourLocal` while it runs; the ↻ button refreshes on demand. Watch history is stored in `.local-history.json`.

## 3. Deploy to Google Cloud Run (HTTPS, ~$0–1/mo)
Needed for a proper phone install (Safari requires HTTPS for a good home-screen app).
```sh
PROJECT=your-gcp-project; REGION=us-central1
gcloud services enable run.googleapis.com cloudbuild.googleapis.com cloudscheduler.googleapis.com firestore.googleapis.com secretmanager.googleapis.com --project $PROJECT
gcloud firestore databases create --database=metube --location=$REGION --type=firestore-native --project $PROJECT
printf 'YOUR-PASSWORD' | gcloud secrets create metube-pin --data-file=- --project $PROJECT
openssl rand -base64 32 | tr -d '\n' | gcloud secrets create metube-session --data-file=- --project $PROJECT
openssl rand -base64 32 | tr -d '\n' | gcloud secrets create metube-refresh-key --data-file=- --project $PROJECT
gcloud iam service-accounts create metube-run --project $PROJECT
SA=metube-run@$PROJECT.iam.gserviceaccount.com
for s in metube-pin metube-session metube-refresh-key; do gcloud secrets add-iam-policy-binding $s --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor --project $PROJECT; done
gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=roles/datastore.user \
  --condition="expression=resource.name==\"projects/$PROJECT/databases/metube\",title=metube-db-only"
gcloud run deploy metube --source . --region $REGION --project $PROJECT --service-account $SA \
  --allow-unauthenticated --max-instances 2 --memory 256Mi --set-env-vars FIRESTORE_DB=metube \
  --set-secrets METUBE_PIN=metube-pin:latest,SESSION_SECRET=metube-session:latest,REFRESH_KEY=metube-refresh-key:latest
```
Daily refresh (Cloud Run has no timer, so Cloud Scheduler calls it):
```sh
URL=$(gcloud run services describe metube --region $REGION --project $PROJECT --format='value(status.url)')
KEY=$(gcloud secrets versions access latest --secret metube-refresh-key --project $PROJECT)
gcloud scheduler jobs create http metube-daily-refresh --project $PROJECT --location $REGION --schedule="0 12 * * *" --time-zone="YOUR/TIMEZONE" --uri=$URL/api/refresh --http-method=POST --headers="x-refresh-key=$KEY"
```
Redeploy after edits with the same `gcloud run deploy` command.

## 4. Install on your phone
Open the URL in Safari → Share → Add to Home Screen. Log in once; it stays signed in for a year.

## Security notes
Use a long password, not a short PIN. Failed logins are rate-limited (5 per IP / 30 total per 15 min) and instances are capped at 2. The embedded player does not block YouTube's own ads; add a content blocker (AdGuard, 1Blocker) in Safari for that.

## Extras
`templates/` has blank Markdown/JSON entry templates for channels and books. MIT licensed.
