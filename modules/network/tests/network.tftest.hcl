# terraform test — runs against a mock AWS provider: no credentials, nothing
# is created. Run from modules/network: terraform init && terraform test

mock_provider "aws" {
  override_data {
    target = data.aws_availability_zones.available
    values = {
      names = ["ap-south-1a", "ap-south-1b", "ap-south-1c"]
    }
  }
}

variables {
  app_name          = "superpower"
  environment       = "prod"
  aws_region        = "ap-south-1"
  vpc_cidr          = "10.22.0.0/16"
  nat_gateway_count = 3
  flow_logs_s3_arn  = "arn:aws:s3:::superpower-logs-prod-ap-south-1/vpc-flow-logs"
  endpoint_client_security_groups = {
    api_task    = { id = "sg-api", description = "HTTPS from API task SG" }
    worker_task = { id = "sg-worker", description = "HTTPS from worker task SG" }
  }
}

run "prod_address_plan_and_names" {
  command = apply

  assert {
    condition     = aws_vpc.main.cidr_block == "10.22.0.0/16"
    error_message = "VPC CIDR must be the region's /16."
  }
  assert {
    condition     = [for k in ["1", "2", "3"] : aws_subnet.public[k].cidr_block] == ["10.22.1.0/24", "10.22.2.0/24", "10.22.3.0/24"]
    error_message = "Public subnets must be 10.x.1–3.0/24."
  }
  assert {
    condition     = [for k in ["1", "2", "3"] : aws_subnet.private[k].cidr_block] == ["10.22.16.0/20", "10.22.32.0/20", "10.22.48.0/20"]
    error_message = "Private subnets must be 10.x.16/32/48.0/20."
  }
  assert {
    condition     = [for k in ["1", "2", "3"] : aws_subnet.private[k].availability_zone] == ["ap-south-1a", "ap-south-1b", "ap-south-1c"]
    error_message = "One subnet per AZ, in the first three AZs."
  }
  assert {
    condition     = alltrue([for s in aws_subnet.public : s.map_public_ip_on_launch]) && !anytrue([for s in aws_subnet.private : s.map_public_ip_on_launch])
    error_message = "Only public subnets auto-assign public IPs."
  }
  assert {
    condition     = aws_subnet.private["2"].tags.Name == "superpower-backend-private-2-prod" && aws_route_table.private["3"].tags.Name == "superpower-backend-private-rt-3-prod"
    error_message = "Resource names must match the pre-module names."
  }
  assert {
    condition     = length(aws_nat_gateway.nat) == 3 && [for k in ["1", "2", "3"] : aws_route.private_nat[k].nat_gateway_id] == aws_nat_gateway.nat[*].id
    error_message = "With 3 NATs, each AZ routes through its own."
  }
  assert {
    condition     = aws_nat_gateway.nat[2].subnet_id == aws_subnet.public["3"].id
    error_message = "NAT n lives in public subnet n."
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 6 && length(aws_vpc_endpoint.interface["ecr_api"].subnet_ids) == 3
    error_message = "Prod gets all six interface endpoints in three AZs."
  }
  assert {
    condition     = aws_vpc_endpoint.interface["cloudwatch_metrics"].service_name == "com.amazonaws.ap-south-1.monitoring" && aws_vpc_endpoint.interface["cloudwatch_metrics"].private_dns_enabled && aws_vpc_endpoint.interface["cloudwatch_metrics"].tags.Name == "superpower-cloudwatch-metrics-endpoint-prod"
    error_message = "CloudWatch metrics (PutMetricData) go through their own interface endpoint, not the NAT (L17)."
  }
  assert {
    condition     = aws_vpc_endpoint.interface["cloudwatch_logs"].service_name == "com.amazonaws.ap-south-1.logs" && aws_vpc_endpoint.interface["cloudwatch_logs"].tags.Name == "superpower-cloudwatch-logs-endpoint-prod"
    error_message = "Endpoint service names and Name tags must match the pre-module ones."
  }
  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.endpoints_from_client) == 2 && aws_vpc_security_group_ingress_rule.endpoints_from_client["worker_task"].referenced_security_group_id == "sg-worker"
    error_message = "Each client SG gets a 443 ingress rule on the endpoint SG."
  }
  assert {
    condition     = length(aws_vpc_endpoint.s3.route_table_ids) == 3
    error_message = "The S3 gateway endpoint is attached to all three private route tables."
  }
  assert {
    condition     = output.private_subnet_ids == [for k in ["1", "2", "3"] : aws_subnet.private[k].id]
    error_message = "private_subnet_ids is ordered AZ 1 to 3."
  }
  assert {
    condition     = alltrue([for s in aws_subnet.private : s.timeouts.delete == "40m"])
    error_message = "Private subnets wait up to 40 minutes on delete, for a VPC Lambda's network interfaces to be released."
  }
  assert {
    condition     = aws_internet_gateway.igw.vpc_id == aws_vpc.main.id && aws_internet_gateway.igw.tags.Name == "superpower-backend-igw-prod"
    error_message = "The internet gateway must be attached to the VPC and named after the app and environment."
  }
  assert {
    condition     = aws_route_table.public.vpc_id == aws_vpc.main.id && aws_route_table.public.tags.Name == "superpower-backend-public-rt-prod"
    error_message = "The single public route table must belong to the VPC and be named after the app and environment."
  }
  assert {
    condition     = aws_route.internet.route_table_id == aws_route_table.public.id && aws_route.internet.destination_cidr_block == "0.0.0.0/0" && aws_route.internet.gateway_id == aws_internet_gateway.igw.id
    error_message = "The public route table must send 0.0.0.0/0 to the internet gateway."
  }
  assert {
    condition     = length(aws_route_table_association.public) == 3 && alltrue([for k in ["1", "2", "3"] : aws_route_table_association.public[k].subnet_id == aws_subnet.public[k].id && aws_route_table_association.public[k].route_table_id == aws_route_table.public.id])
    error_message = "Every public subnet must be associated with the public route table."
  }
  assert {
    condition     = length(aws_eip.nat) == 3 && alltrue([for e in aws_eip.nat : e.domain == "vpc"]) && aws_eip.nat[1].tags.Name == "superpower-nat-eip-2-prod" && aws_nat_gateway.nat[*].allocation_id == aws_eip.nat[*].id
    error_message = "Each NAT gateway must get its own VPC Elastic IP, numbered from 1."
  }
  assert {
    condition     = length(aws_route_table_association.private) == 3 && alltrue([for k in ["1", "2", "3"] : aws_route_table_association.private[k].subnet_id == aws_subnet.private[k].id && aws_route_table_association.private[k].route_table_id == aws_route_table.private[k].id])
    error_message = "Each private subnet must be associated with its own AZ's private route table."
  }
}

run "prod_flow_logs_to_s3_as_parquet" {
  command = apply

  assert {
    condition     = aws_flow_log.vpc[0].vpc_id == aws_vpc.main.id && aws_flow_log.vpc[0].traffic_type == "ALL" && aws_flow_log.vpc[0].log_destination_type == "s3" && aws_flow_log.vpc[0].log_destination == "arn:aws:s3:::superpower-logs-prod-ap-south-1/vpc-flow-logs"
    error_message = "With flow_logs_s3_arn set, every flow of the VPC is logged to that bucket and prefix (L10)."
  }
  assert {
    condition     = one(aws_flow_log.vpc[0].destination_options).file_format == "parquet" && one(aws_flow_log.vpc[0].destination_options).hive_compatible_partitions && one(aws_flow_log.vpc[0].destination_options).per_hour_partition
    error_message = "Flow logs are Parquet in hourly Hive-style partitions (Athena-ready)."
  }
  assert {
    condition     = aws_flow_log.vpc[0].tags.Name == "superpower-backend-vpc-flow-logs-prod" && output.flow_log_id == aws_flow_log.vpc[0].id
    error_message = "The flow log is named after the app and environment, and its ID is an output."
  }
}

run "stg_two_nats_share_az2" {
  command = apply

  variables {
    environment       = "stg"
    vpc_cidr          = "10.13.0.0/16"
    nat_gateway_count = 2
    flow_logs_s3_arn  = null
  }

  assert {
    condition     = length(aws_flow_log.vpc) == 0 && output.flow_log_id == null
    error_message = "Without flow_logs_s3_arn there is no flow log."
  }

  assert {
    condition     = length(aws_nat_gateway.nat) == 2 && aws_route.private_nat["3"].nat_gateway_id == aws_nat_gateway.nat[1].id && aws_route.private_nat["1"].nat_gateway_id == aws_nat_gateway.nat[0].id
    error_message = "With 2 NATs, AZ 3 shares AZ 2's NAT."
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 6 && length(aws_vpc_endpoint.interface["cloudwatch_metrics"].subnet_ids) == 2
    error_message = "Stg gets interface endpoints in two AZs."
  }
  assert {
    condition     = aws_subnet.public["1"].cidr_block == "10.13.1.0/24"
    error_message = "Subnets follow the region's /16."
  }
}

run "dev_single_nat_no_interface_endpoints" {
  command = apply

  variables {
    environment       = "dev"
    vpc_cidr          = "10.2.0.0/16"
    nat_gateway_count = 1
    flow_logs_s3_arn  = null
  }

  assert {
    condition     = length(aws_nat_gateway.nat) == 1 && alltrue([for r in aws_route.private_nat : r.nat_gateway_id == aws_nat_gateway.nat[0].id])
    error_message = "With 1 NAT, all private subnets share it."
  }
  assert {
    condition     = length(aws_vpc_endpoint.interface) == 0 && length(aws_security_group.vpc_endpoints_sg) == 0 && length(aws_vpc_security_group_ingress_rule.endpoints_from_client) == 0
    error_message = "Dev/sbx get no interface endpoints, endpoint SG or rules."
  }
  assert {
    condition     = aws_vpc_endpoint.s3.vpc_endpoint_type == "Gateway"
    error_message = "The free S3 gateway endpoint exists in every environment."
  }
}

run "rejects_a_non_slash_16" {
  command = plan

  variables {
    vpc_cidr = "10.22.0.0/20"
  }

  expect_failures = [var.vpc_cidr]
}

run "rejects_a_flow_log_destination_that_isnt_a_bucket" {
  command = plan

  variables {
    flow_logs_s3_arn = "arn:aws:logs:ap-south-1:111111111111:log-group:flow"
  }

  expect_failures = [var.flow_logs_s3_arn]
}

run "rejects_four_nat_gateways" {
  command = plan

  variables {
    nat_gateway_count = 4
  }

  expect_failures = [var.nat_gateway_count]
}
