# Security policy

Supabody holds health data, so we take reports seriously and answer them quickly.

## Reporting a problem

Report a vulnerability privately through GitHub: on the repository's **Security** tab, choose
**Report a vulnerability**. Please do not open a public issue, discussion or pull request for it.

Include what is affected (the hosted service at supabody.app, the code, or both), how to reproduce
it, and what an attacker could reach. We confirm receipt within three working days and keep you
informed until it is fixed. We credit you in the release notes unless you prefer otherwise.

## Scope

- The code in this repository, in its latest release and on `main`.
- The hosted service at supabody.app. Test only against your own account; do not access other
  people's data, degrade the service or use automated scanning that sends large volumes of
  requests.

Self-hosted servers are run by their operators; report problems in the code to us, and problems
in a particular server to its operator.

## Supported versions

Fixes go into `main` and the next release. Self-hosters update with
`git pull && ./docker/setup.sh`.
