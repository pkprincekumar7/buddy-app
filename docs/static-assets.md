# Static Assets (Images)

Avatar stage-splash images, Ivy's intro image, the famous-people portraits and the mobile app builds are stored in S3 and served differently depending on the environment. **Two separate buckets are used** — a dedicated local bucket that is never touched by Terraform, and a per-environment deployed bucket. The deployed bucket is pre-created per environment; the edge stack only reads it (`infra-live-edge/terraform/data.tf`) and manages its policy (`s3_backend_policy.tf`).

> **Unused images:** the `child_activity_game/` images are no longer used by either app (the activity game was removed); they can be removed from the buckets.

## How images are served

| Environment | Bucket | Path | How it works |
|---|---|---|---|
| **Local dev** | dedicated local bucket (set via `ASSETS_BUCKET_NAME` in `.env`) | `/app-assets/<path>` via Vite proxy (web) | `vite.config.ts` proxies `/app-assets/*` to `https://<bucket>.s3.us-east-1.amazonaws.com`. The bucket has a public `s3:GetObject` policy on `app-assets/*` — no AWS credentials required. |
| **Deployed (dev/sbx/stg/prod)** | per-environment bucket (set via the `ASSETS_BUCKET_NAME` GitHub environment variable) | `/app-assets/<path>` via CloudFront | CloudFront `/app-assets/*` behaviour proxies to the bucket using OAC (SigV4 signing). No public S3 access needed. |

The mobile app loads `${CDN_BASE_URL}/app-assets/<path>` (`frontend-app/src/lib/env.ts`): the CloudFront domain in deployed builds (`build-android-apk.yml` and `build-ios-ipa.yml` set it), and the web Vite dev server (and its proxy) in local dev when `CDN_BASE_URL` is unset.

Both apps resolve a theme-aware avatar stage path at runtime: `stage-01-dark.png` / `stage-01-light.png`. No environment-specific URL logic lives in the component. If an image fails to load, the splash is skipped and the page shows as normal (`StageSplash`'s `onError`).

> **Note — CDN edge caching:** Local dev sends requests directly to the S3 regional endpoint in `us-east-1` — there is no CDN, no edge caching, and no geographic distribution. Only deployed CloudFront distributions serve from edge locations.

## S3 bucket folder structure

Everything lives under the `app-assets/` prefix:

```
app-assets/
  avatars/
    ivy-intro.jpg            — Ivy's intro image (onboarding, both apps)
    — video stages (1, 2, 4, 7) — .mp4 only, no .png:
    stage-01-dark.mp4  stage-01-light.mp4
    stage-02-dark.mp4  stage-02-light.mp4
    stage-04-dark.mp4  stage-04-light.mp4
    stage-07-dark.mp4  stage-07-light.mp4
    — image stages (3, 5, 6, 8, 9, 10) — .png only, no .mp4:
    stage-03-dark.png  stage-03-light.png
    stage-05-dark.png  stage-05-light.png
    stage-06-dark.png  stage-06-light.png
    stage-08-dark.png  stage-08-light.png
    stage-09-dark.png  stage-09-light.png
    stage-10-dark.png  stage-10-light.png
  famous_people/
    <Name>.png               — one per famous person on the personality profile,
                               spaces in the name as underscores (both apps)
  applications/              — written by CI, not by hand
    android/
      app-release-<timestamp>.apk   — the newest 5 kept (APKS_KEPT, build-android-apk.yml)
      latest.json                   — names the newest APK; read by the download route
    ios/
      Superpower-<timestamp>.ipa    — all kept (build-ios-ipa.yml)
```

`<timestamp>` is UTC, `YYYY-MM-DD-HH-MM-SS`.

### APK download route

`GET /api/v1/downloads/apk` (the shared service, parents only) reads `latest.json` and returns a presigned GET for that APK, valid 300 s, downloading as `superpower-android.apk`. With no build yet it returns `404 apk_not_available`. The shared runtime's `s3-apk` task policy allows `s3:GetObject` on `app-assets/applications/android/*` and `s3:ListBucket` on that prefix only (`infra-live-backend/terraform/services.tf`).

## Step 1 — Create and configure the local bucket (one-time)

This is a **dedicated bucket used only for local development**. It is never referenced by Terraform, so its configuration is managed manually and will never be overwritten by a Terraform apply or destroy.

### 1a. Create the bucket

1. Open the [S3 console](https://s3.console.aws.amazon.com/s3/) and click **Create bucket**
2. Set **Bucket name** to your chosen local bucket name — note it down, you will set this as `ASSETS_BUCKET_NAME` in `.env`
3. Set **AWS Region** to `us-east-1`
4. Leave all other settings at their defaults and click **Create bucket**

### 1b. Relax Block Public Access

1. Click on the bucket you just created → **Permissions** tab → **Block public access (bucket settings)** → **Edit**
2. Uncheck the following two settings:
   - **Block public access to buckets and objects granted through new public bucket or access point policies**
   - **Block public and cross-account access to buckets and objects through any public bucket or access point policies**
3. Leave the top two checkboxes checked (they block ACL-based public access, which is not used here)
4. Click **Save changes** → type `confirm` → **Confirm**

### 1c. Add a bucket policy

1. Still on the **Permissions** tab, scroll to **Bucket policy** → **Edit**
2. Paste the following (replace `<your-local-bucket>` with your actual bucket name):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowPublicGetAssets",
      "Effect": "Allow",
      "Principal": "*",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::<your-local-bucket>/app-assets/*"
    }
  ]
}
```

3. Click **Save changes**

### 1d. Create the folder structure

Images live directly in S3 — there is no `app-assets/` folder in this repository.

1. Click on the bucket → **Objects** tab → **Create folder** → name it `app-assets` → **Create folder**
2. In `app-assets/`, create a folder named `avatars` — this holds Ivy's intro image and the stage-splash images shown at points in the app's journey (`PersonalityJourney`, `LifePathway`, `GrowthAreas` on web; see `docs/frontend.md`), not the Onboarding page itself despite the "stage" numbering starting at 1.
3. In `app-assets/`, create a folder named `famous_people`.

`applications/` needs no folder: CI writes it to the deployed buckets.

## Step 2 — Upload images

Open each folder in the S3 console, click **Upload** → **Add files**, and upload:

| Folder | Files |
|---|---|
| `avatars/` | `ivy-intro.jpg` |
| `avatars/` (video stages — .mp4 only) | `stage-01-dark.mp4`, `stage-01-light.mp4`, `stage-02-dark.mp4`, `stage-02-light.mp4`, `stage-04-dark.mp4`, `stage-04-light.mp4`, `stage-07-dark.mp4`, `stage-07-light.mp4` |
| `avatars/` (image stages — .png only) | `stage-03-dark.png`, `stage-03-light.png`, `stage-05-dark.png`, `stage-05-light.png`, `stage-06-dark.png`, `stage-06-light.png`, `stage-08-dark.png`, `stage-08-light.png`, `stage-09-dark.png`, `stage-09-light.png`, `stage-10-dark.png`, `stage-10-light.png` |
| `famous_people/` | `<Name>.png` for each famous person the profiles name, spaces as underscores (`First_Last.png`) |

## Step 3 — Local dev setup

**Vite dev server (`npm run dev`):**

1. Ensure `frontend/.env` has `ASSETS_BUCKET_NAME` set to your local bucket name:
   ```env
   ASSETS_BUCKET_NAME=<your-local-bucket-name>
   ```
2. Run:
   ```bash
   cd frontend && npm run dev
   ```

**Docker Compose:**

Ensure `ASSETS_BUCKET_NAME` is set to your local bucket name in the root `.env`, then start the stack. The frontend's `/app-assets/` proxy reads the real S3 bucket of that name, unsigned, in either mode ([Manual and test modes](getting-started.md#manual-and-test-modes)); only the APK link follows the mode (Moto in test mode, `.env.test`'s `ASSETS_BUCKET_NAME`). Manual mode:
```bash
docker compose up -d --build
```

nginx proxies `/app-assets/*` requests directly to S3.

If `ASSETS_BUCKET_NAME` is not set, the images don't load; the stage splashes are skipped and the pages still work.

---

## Uploads bucket (user-generated content)

Child profile photos (the children service) and plan photos (the transform service) are stored in a **separate uploads bucket**. Locally it lives in Moto, the local AWS emulator; deployed buckets are created by hand and their access control is managed by Terraform.

### Upload and display flow

Both services use the shared helper in `backend/common/uploads.py`.

**Upload (all environments):** The service generates a presigned S3 form upload (5 minutes) for a new key, plus a presigned GET URL for it (`POST /api/v1/children/{id}/avatar/presign` returns `upload_url`, `upload_fields`, `avatar_key` and `avatar_url`; transform's is `POST …/transform/photos/presign`). Its signed policy pins the key and the `Content-Type` and limits the file to 5 MB, so S3 itself refuses a bigger one (APP-07). The browser POSTs the fields and then the file directly to S3, then sends the **key** back (e.g. `PATCH /api/v1/children/{id}` with `avatar_key`). The service accepts only a key under that child's prefix for that kind of photo, and checks with `HeadObject` that the object exists, is an allowed image and is at most 5 MB (checked again, whatever S3 was told); a refused object is deleted, and one never saved is swept after a day (`backend/common/upload_tracking.py`). `PutObject` never requires public bucket access.

**Display (all environments):** MongoDB stores only the S3 key (`uploads/...`). Each API read returns an **S3 presigned GET URL** (`https://{bucket}.s3.{region}.amazonaws.com/uploads/...?X-Amz-...`, `UPLOADS_URL_TTL_SECONDS`, default 1 h) signed with the service's own AWS credentials (EDGE-05, see [infra-operations.md](infra-operations.md#photo-urls-edge-05)). Deployed buckets have **all four Block Public Access settings ON** and only Terraform's HTTPS-only bucket policy (`infra-live-backend/terraform/s3.tf`, TF-05). Photos never go through CloudFront.

### Local dev (Moto)

Nothing to create in AWS: the compose stack's children and transform services (and their workers) call Moto for S3, with Moto's dummy credentials. The shared service uses S3 too (the assets bucket, for the APK link): in test mode `.env.test` sets `ASSETS_BUCKET_NAME` to a Moto bucket (`person-local-assets-bucket`), which `scripts/local-aws-setup.py` creates. Moto is the compose `moto` service, and `moto-setup` creates the buckets (and the event topics and queues) on every `docker compose up`, before the services start.

`scripts/local-aws-setup.py` creates the uploads bucket in Moto with a CORS rule for the local frontend origins, so the browser can post to a presigned URL. That's the test mode; in manual mode the photos go to a real bucket instead ([Manual and test modes](getting-started.md#manual-and-test-modes); its policy, CORS and setup are in [local/aws-manual](../local/aws-manual/README.md)). The keys involved (`.env.test` sets the Moto values):

```env
UPLOADS_BUCKET_NAME=person-local-uploads-bucket-ap-south-1
# UPLOADS_URL_TTL_SECONDS=3600
LOCAL_S3_URL=http://moto:5000                    # what the services call for S3; empty: AWS's S3
LOCAL_S3_PUBLIC_URL=http://localhost:5050        # what presigned URLs point at; empty: AWS's S3
```

Compose passes `LOCAL_S3_URL` to the services as `AWS_ENDPOINT_URL_S3` (S3 alone; `LOCAL_MOTO_URL`, as `AWS_ENDPOINT_URL`, is SNS, SQS and the rest) and `LOCAL_S3_PUBLIC_URL` as `AWS_PUBLIC_ENDPOINT_URL`, so the browser on the same machine can open the presigned URLs. Both empty, the services and the URLs use the regional S3 endpoint.

In ECS (dev/sbx/stg/prod) no AWS keys are set — the ECS task role provides credentials. Those role credentials sign both the presigned POST (upload) and GET (view) URLs. The role's `s3-uploads` policy allows `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on the service's own prefix, `s3:ListBucket` on that prefix and `s3:GetBucketLocation` (`infra-live-backend/terraform/services.tf`). children has only `uploads/*/*/avatar/*`, transform only `uploads/*/*/ninety-day-plan/*`.

> **Production:** For deployed environments (dev/sbx/stg/prod), CORS is managed automatically by Terraform (`infra-live-backend/terraform/s3.tf`) — `AllowedOrigins` is set to the CloudFront app domain. Deployed environments get their CSP from CloudFront's response headers policy (`infra-live-edge/terraform/response_headers.tf`), not nginx: `img-src` and `connect-src` list each active backend region's uploads bucket (the presigned URLs), built from the backend regions, so a new region is covered once the edge stack is applied with it. The nginx CSP in `frontend/nginx.conf` and `frontend/nginx.conf.template` applies only to the local Docker stack and the frontend container. Like prod's, it lists one exact uploads origin, which `frontend/nginx-start.sh` builds: Moto's (`LOCAL_S3_PUBLIC_URL`) in test mode, else `https://<UPLOADS_BUCKET_NAME>.s3.<AWS_REGION>.amazonaws.com`.

Objects are stored as `uploads/<location>/<child_id>/<kind>/<uuid>.<ext>`, where `<kind>` is `avatar` or `ninety-day-plan` (`Uploads.new_key()` in `backend/common/uploads.py` always leads with the user's sharding `location` value — e.g. `eu` for a user registered from Germany, assigned from their country at registration — not the AWS region). S3 creates the prefixes on first upload; no folder needs creating.

### Deployed bucket setup (one-time, per environment)

For deployed environments (dev/sbx/stg/prod), the uploads bucket is also created manually but all access control is managed by Terraform — **do not** relax Block Public Access or add a bucket policy manually. After creating the bucket:

1. Create one uploads bucket per backend region with all Block Public Access settings **ON** (the default). stg/prod run in `ap-south-1` only; dev/sbx need one in each region they apply
2. Add each bucket name to the `UPLOADS_BUCKET_NAMES` GitHub environment **variable** (a JSON map of region to bucket, e.g. `{"ap-south-1": "<bucket>"}`; used by `terraform-live-backend.yml` and `terraform-live-edge.yml`, see [ci-cd.md](ci-cd.md))
3. Apply `infra-live-backend` — sets up CORS (for the presigned form POST), lifecycle, the HTTPS-only bucket policy, and IAM (the `s3-uploads` policy above)
4. Apply `infra-live-edge` — adds the bucket's host to the CSP `connect-src` (the browser POSTs to it) and `img-src` (it shows the presigned GET URLs)
