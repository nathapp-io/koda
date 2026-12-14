# @nathapp/koda-runner

The koda fleet runner daemon. It enrolls with a koda server, takes the nax jobs and agent threads the server
dispatches, runs them on this host and reports back. It is released with koda at the same version.

## Requirements

- Bun 1.4.5 or newer (the runner is Bun-only)
- nax 0.83.1 or newer on the service PATH, trusting the runner's workspace root
- git 2.30 or newer; gh or glab for the forges you use

## Install

```sh
bun add -g @nathapp/koda-runner@<version>
koda-runner enroll --server https://koda.example.com --token <enrollment token> --workspace <dir>
sudo "$(command -v bun)" "$(bun pm bin -g)/../install/global/node_modules/@nathapp/koda-runner/dist/main.js" \
  --home ~/.koda-runner install-service --user "$USER" --print   # then again without --print
```

The service runs the bun and the entry file that run `install-service`. `sudo` resets `PATH` on Linux, so name both
explicitly as above (run it as the service user, with sudo rights), and check the printed `ExecStart` or
`ProgramArguments`. `--print` shows the unit and the commands and changes nothing. An upgrade keeps the same paths.

A second runner on the same host (say one for a test server and one for production) needs its own service:
add `--name prod` to install `koda-runner-prod` / `dev.koda.runner-prod`, and pass the same `--name` to
`uninstall-service`. See `docs/deployment/runner.md`.

## Upgrade

```sh
bun add -g @nathapp/koda-runner@<version>
sudo systemctl restart koda-runner                       # Linux
sudo launchctl kickstart -k system/dev.koda.runner       # macOS
```

A runner speaks one fleet protocol version; a server that needs a newer one refuses its sync until it is upgraded.

## Notes

- Source, issues and the full deployment guide: https://github.com/nathapp-io/koda (`docs/deployment/runner.md`).
