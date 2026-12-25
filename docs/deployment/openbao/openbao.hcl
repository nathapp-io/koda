# OpenBao server configuration for koda's secret store: one node, integrated storage.
# Set-up steps: docs/guides/secret-store-openbao.md. Written for OpenBao 2.7.4.

ui           = false
api_addr     = "https://127.0.0.1:8200"
cluster_addr = "https://127.0.0.1:8201"

storage "raft" {
  path    = "/var/lib/openbao/data"
  node_id = "openbao-1"
}

listener "tcp" {
  address       = "127.0.0.1:8200"
  tls_cert_file = "/etc/openbao/tls/openbao.crt"
  tls_key_file  = "/etc/openbao/tls/openbao.key"
}

# Linux only: a container cannot reach the host's loopback address. Listen on the Docker bridge
# gateway too (replace the address with yours, see the guide). Docker Desktop does not need this.
# listener "tcp" {
#   address       = "172.17.0.1:8200"
#   tls_cert_file = "/etc/openbao/tls/openbao.crt"
#   tls_key_file  = "/etc/openbao/tls/openbao.key"
# }

# Auto-unseal from a 32-byte key file. Whoever holds this file and a copy of the storage can read the
# everyday area: mode 0600, service user only, and never beside a snapshot.
seal "static" {
  current_key_id = "key-1"
  current_key    = "file:///etc/openbao/seal.key"
}

# Audit devices are declared here: enabling one through the API is refused by default.
# With a single device, OpenBao stops answering requests while it cannot write this file.
audit "file" "file" {
  description = "Request and response audit log"
  options {
    file_path = "/var/log/openbao/audit.log"
  }
}
