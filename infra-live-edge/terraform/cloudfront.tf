# ---------------------------------------------------------------------------
# CloudFront — global CDN serving the React SPA and proxying the API
#
# Two origins:
#   s3-frontend  — static assets from S3 (default behaviour)
#   alb-backend  — FastAPI backend behind the ALB (/api/* behaviour)
#
# CloudFront→ALB uses HTTPS only to the internal ALB subdomain, one per
# backend region (e.g. superpower-internal-dev-ap-south-1.learning-dev.com). End-user
# TLS is terminated at CloudFront. ALB→ECS is HTTP within the VPC.
# ---------------------------------------------------------------------------

locals {
  cache_policy_optimized                = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  cache_policy_disabled                 = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  origin_request_cors_s3                = "88a5eaf4-2fd4-4709-b370-b4c650ea3fcf"
  origin_request_all_viewer_except_host = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

  # The region whose ALB is the alb-backend origin itself: what /api/health reaches
  # (the jwt_validator passes it untouched; every other /api/* request is re-routed by
  # its token). Picked at apply time via var.bootstrap_region; "auto" means the first
  # region in backend_regions.
  bootstrap_region = var.bootstrap_region == "auto" ? var.backend_regions[0] : var.bootstrap_region

  # The X-Origin-Verify value CloudFront sends: the incoming one during a
  # rotation, otherwise the current one (see docs/infra-operations.md
  # "Rotating the origin-verify secret").
  origin_verify_header_value = var.origin_verify_secret_next != "" ? var.origin_verify_secret_next : var.origin_verify_secret
}

# SPA fallback, scoped to the default (S3 frontend) behaviour only: rewrites
# client-side routes (no file extension) to /index.html at viewer-request, so
# a missing file is a real 404 and API errors pass through untouched. See
# ../functions/spa-rewrite.js for the exact rules.
resource "aws_cloudfront_function" "spa_rewrite" {
  name    = "${var.app_name}-${var.environment}-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "SPA fallback: extensionless paths -> /index.html (default behaviour only)"
  publish = true
  code    = file("${path.module}/../functions/spa-rewrite.js")
}

resource "aws_cloudfront_distribution" "frontend" {
  #checkov:skip=CKV_AWS_86:CloudFront access logs not enabled — S3 logging bucket deferred; application-level logs go to CloudWatch
  #checkov:skip=CKV_AWS_310:Origin failover (active/passive origin groups) not configured — each region's origin serves its own distinct location/path, not a failover pair for the same content
  #checkov:skip=CKV_AWS_374:CloudFront geo restriction unused — unserved countries are geo-blocked by the WAF instead (GeoBlockUnservedCountries in waf.tf; stg/prod, where enable_waf = true), which can return a JSON 403 body
  #checkov:skip=CKV2_AWS_47:Log4j AMR rule not added — the backend is Python, not Java; Log4Shell does not apply; Core Rule Set already covers OWASP Top 10
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${var.app_name} frontend (${var.environment})"
  default_root_object = "index.html"
  aliases             = [local.fqdn]
  web_acl_id          = var.enable_waf ? aws_wafv2_web_acl.frontend[0].arn : null

  price_class = var.cloudfront_price_class

  # -- Origins -----------------------------------------------------------------

  origin {
    origin_id                = "s3-frontend"
    domain_name              = data.aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.frontend.id
  }

  origin {
    origin_id                = "s3-backend-assets"
    domain_name              = data.aws_s3_bucket.backend.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.backend_assets.id
  }

  # No uploads origins: child photos are private and never served through
  # CloudFront. The API returns short-lived S3 presigned GET URLs for them
  # (EDGE-05, backend/common/uploads.py), so a photo URL can't be
  # shared or kept, and /uploads/* here falls through to the default
  # behaviour — a 404 from the frontend bucket (spa_rewrite leaves it alone).

  origin {
    origin_id = "alb-backend"
    # The jwt_validator Lambda@Edge (lambda_edge.tf) re-points request.origin to the
    # token's region for every /api/* request but /api/health, which lands here (see
    # local.bootstrap_region above). The origin also carries X-Origin-Verify, which the
    # function copies when it re-points.
    domain_name = local.regional_alb_fqdns[local.bootstrap_region]

    # Lets the ALB's listener rule (infra-live-backend's aws_lb_listener_rule.
    # from_cloudfront) tell requests that came through this distribution apart
    # from requests sent straight to the ALB's DNS name via some other
    # CloudFront distribution — both would otherwise pass the ALB security
    # group's CloudFront-prefix-list check equally.
    #
    # This is the ONLY place the edge stack puts the secret. The jwt_validator
    # Lambda@Edge copies this header from request.origin when it re-routes to
    # another region's ALB, so the value never appears in the function code,
    # and rotating it needs no Lambda redeploy.
    custom_header {
      name  = "X-Origin-Verify"
      value = local.origin_verify_header_value
    }

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      # The longest an API request waits: generation runs as jobs (no request waits on
      # an LLM), so it's speech-to-text, which shared bounds below this
      # (TRANSCRIPTION_TIMEOUT_SECONDS, backend/shared/app/runtime.py) to answer 502
      # itself rather than CloudFront's 504. 60 s is CloudFront's maximum without a
      # quota increase; CloudFront's default of 30 s would be too short.
      origin_read_timeout = 60
    }
  }

  # -- Default behaviour: S3 static assets ------------------------------------

  default_cache_behavior {
    target_origin_id       = "s3-frontend"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id            = local.cache_policy_optimized
    origin_request_policy_id   = local.origin_request_cors_s3
    response_headers_policy_id = aws_cloudfront_response_headers_policy.frontend_security.id

    # SPA routing. Only on this behaviour — /api/* and /app-assets/* must
    # return their own 404s/403s unchanged.
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa_rewrite.arn
    }
  }

  # -- /app-assets/* behaviour: static assets from backend S3 bucket ---
  # /app-assets/ covers all asset subfolders (e.g. child_activity_game/, and any added later).
  # Uses /app-assets/ prefix (not /assets/) to avoid conflicting with Vite build output
  # (index-*.js, index-*.css, fonts) which CloudFront serves from the frontend S3 bucket.

  ordered_cache_behavior {
    path_pattern           = "/app-assets/*"
    target_origin_id       = "s3-backend-assets"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true

    cache_policy_id            = local.cache_policy_optimized
    origin_request_policy_id   = local.origin_request_cors_s3
    response_headers_policy_id = aws_cloudfront_response_headers_policy.assets.id
  }

  # -- /auth/* behaviour: the web app's token handler ---------------------------
  # Sign-in, callback, refresh and sign-out (docs/cognito-auth-plan.md 5.1). The
  # token_handler Lambda@Edge answers every request itself, so the target origin is
  # never reached; it's s3-frontend only because a behaviour must name one. Caching off,
  # and every viewer cookie, query string and header goes to the function (refresh and
  # sign-out read the cookies, the callback its query string, and the CSRF check Origin
  # and Sec-Fetch-Site). origin-request rather than viewer-request for the longer
  # timeout a cold start needs.

  ordered_cache_behavior {
    path_pattern           = "/auth/*"
    target_origin_id       = "s3-frontend"
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    compress               = false

    cache_policy_id            = local.cache_policy_disabled
    origin_request_policy_id   = local.origin_request_all_viewer_except_host
    response_headers_policy_id = aws_cloudfront_response_headers_policy.api_security.id

    lambda_function_association {
      event_type   = "origin-request"
      lambda_arn   = aws_lambda_function.token_handler.qualified_arn
      include_body = false
    }
  }

  # -- /api/* behaviour: proxy to ALB backend ---------------------------------

  ordered_cache_behavior {
    path_pattern           = "/api/*"
    target_origin_id       = "alb-backend"
    viewer_protocol_policy = "https-only"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    compress               = false

    cache_policy_id          = local.cache_policy_disabled
    origin_request_policy_id = local.origin_request_all_viewer_except_host
    # api_security sets X-Content-Type-Options, X-Frame-Options, Referrer-Policy,
    # HSTS, and X-XSS-Protection with override=true, and (via its cors_config)
    # is now also the authoritative source for CORS (Access-Control-*) headers
    # — see response_headers.tf for why. allowed_methods above includes OPTIONS,
    # which preflight requests need in order to reach the origin and come back
    # through this policy at all.
    response_headers_policy_id = aws_cloudfront_response_headers_policy.api_security.id

    # origin-request, not viewer-request: only an origin-request event can
    # change request.origin — in viewer-request CloudFront silently ignores
    # it and every call lands on the alb-backend origin's region.
    lambda_function_association {
      event_type   = "origin-request"
      lambda_arn   = aws_lambda_function.jwt_validator.qualified_arn
      include_body = false
    }
  }

  # -- 404 error caching only (no page rewrite) --------------------------------
  # The SPA fallback is the spa_rewrite function on the default behaviour, not
  # a custom error page: a distribution-wide 404 → 200 /index.html also turned
  # API 404s and missing JS/CSS chunks into 200 HTML (production-readiness-
  # review.md EDGE-03). s3:ListBucket is granted to CloudFront OAC (see
  # infra-live-frontend s3_policy.tf), so a missing frontend file is a real
  # 404. This block only stops CloudFront caching that 404 for the default
  # 10 s, so a chunk uploaded moments later by a deploy is served at once.
  # /api/* uses CachingDisabled, which never caches errors anyway.

  custom_error_response {
    error_code            = 404
    error_caching_min_ttl = 0
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.acm_certificate_arn_us_east_1
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  tags = {
    Name = "${var.app_name}-frontend-cf-${var.environment}"
  }

  # Ensures CloudFront is destroyed before time_sleep fires, which in turn waits
  # 10 min before Lambda@Edge is deleted — gives AWS time to remove edge replicas.
  # Apply order: Lambda → time_sleep (no-op) → CloudFront
  # Destroy order: CloudFront → time_sleep (600s wait) → Lambda
  depends_on = [time_sleep.wait_for_lambda_edge_replica_cleanup]
}
