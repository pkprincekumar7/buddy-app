# The us-east-1 (aws.ssm) mock for every test here: the identity stack's parameters
# (identity.tf), the same for every location and region, since a mock can't vary by key.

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
