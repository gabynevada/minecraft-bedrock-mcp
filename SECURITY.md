# Security

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/gabynevada/minecraft-bedrock-mcp/security/advisories/new)
to report vulnerabilities confidentially. This channel is enabled when the
repository is made public. While the repository is private, contact the
maintainer through your existing private collaboration channel. If the report
button is unavailable after publication, open an issue asking for a private
contact method without including vulnerability details.

Include affected versions, reproduction steps, impact, and a minimal example.
Do not include working credentials or another person's world data. Please allow
time for investigation and a fix before publishing exploit details.

## Supported versions

This project is experimental. Security fixes target the latest release and
`main`; older releases do not receive a separate backport commitment.

## Deployment boundaries

- The administrator `/mcp` endpoint can execute commands and change the world.
  Only give its token to trusted clients. Use separate restricted gameplay
  credentials when appropriate. For one character, give the AI only a
  [Player Mode](docs/player-mode.md) credential. Physical actions can still change blocks.
- Port 8059 is an unauthenticated behavior-pack interface. Keep it on the private
  container network, or loopback for the documented VMware deployment.
- The quick-start MCP listener is published on loopback. For remote access, use
  a trusted private network or an authenticated TLS reverse proxy and configure
  allowed hosts/origins. Do not expose the internal pack API.
- Never use the disposable test token in a persistent deployment. Keep `.env`
  private and rotate credentials if they are exposed.
- Back up worlds before upgrades and before granting an agent write access.
- Beta Minecraft APIs can change between BDS releases; validate upgrades using
  a copy of the world before updating your main server.
