"""The users service: each account's record, its profile (names and address) and app
preferences, and the account's lifecycle in Amazon Cognito (docs/cognito-auth-plan.md).

Endpoints in docs/api.md. `users.invite` makes the account and its Cognito user; the
first-run step (`PUT /api/v1/users/me/onboarding`) makes the profile; account deletion
(4.9) runs from here, and deletes the profile last.
"""
