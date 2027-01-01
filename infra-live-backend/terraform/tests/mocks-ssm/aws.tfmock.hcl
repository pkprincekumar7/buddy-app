# The us-east-1 (aws.ssm) mock for every test here: the identity stack's parameters
# (identity.tf), the same for every location and region, since a mock can't vary by key.

# Which locations are live: every location's pool, in each environment a test may set. A
# test of fewer live locations overrides this in its run.
override_data {
  target = data.aws_ssm_parameters_by_path.identity
  values = { names = [
    "/superpower/dev/identity/apac/issuer",
    "/superpower/dev/identity/br/issuer",
    "/superpower/dev/identity/eu/issuer",
    "/superpower/dev/identity/in/issuer",
    "/superpower/dev/identity/me/issuer",
    "/superpower/dev/identity/us/issuer",
    "/superpower/sbx/identity/apac/issuer",
    "/superpower/sbx/identity/br/issuer",
    "/superpower/sbx/identity/eu/issuer",
    "/superpower/sbx/identity/in/issuer",
    "/superpower/sbx/identity/me/issuer",
    "/superpower/sbx/identity/us/issuer",
    "/superpower/stg/identity/apac/issuer",
    "/superpower/stg/identity/br/issuer",
    "/superpower/stg/identity/eu/issuer",
    "/superpower/stg/identity/in/issuer",
    "/superpower/stg/identity/me/issuer",
    "/superpower/stg/identity/us/issuer",
    "/superpower/prod/identity/apac/issuer",
    "/superpower/prod/identity/br/issuer",
    "/superpower/prod/identity/eu/issuer",
    "/superpower/prod/identity/in/issuer",
    "/superpower/prod/identity/me/issuer",
    "/superpower/prod/identity/us/issuer",
  ] }
}

override_data {
  target = data.aws_ssm_parameter.identity_issuer
  values = { insecure_value = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TestPool" }
}
override_data {
  target = data.aws_ssm_parameter.identity_client_ids
  values = { insecure_value = "{\"mobile\":\"mobileclientid\",\"web\":\"webclientid\"}" }
}
override_data {
  target = data.aws_ssm_parameter.identity_user_pool_id
  values = { insecure_value = "ap-south-1_TestPool" }
}
override_data {
  target = data.aws_ssm_parameter.identity_user_pool_arns
  values = { insecure_value = "[\"arn:aws:cognito-idp:ap-south-1:111111111111:userpool/ap-south-1_TestPool\"]" }
}
override_data {
  target = data.aws_ssm_parameter.identity_ledger_bucket
  values = { insecure_value = "superpower-test-deletion-ledger" }
}
