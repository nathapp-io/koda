# What koda's token may do: the values of the everyday area, and keeping itself alive. Nothing else.
path "everyday/data/*" {
  capabilities = ["create", "read", "update", "delete"]
}

path "everyday/metadata/*" {
  capabilities = ["create", "read", "update", "delete"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}
