# Company laptop — STRICT, no exceptions

This is a company-managed laptop. Never run anything that could trip IT/security
monitoring or make the IT team call us. When in doubt, don't run it — ask first.

Never run:
- System / identity probing: `hostname`, `whoami`, `id`, `systeminfo`, `uname`,
  `env`/`printenv` dumps, process listings (`ps`, `tasklist`), installed-software
  lists, reading Windows host config, registry, or files under `/mnt/c` outside
  this project.
- Network probing: `nslookup`, `dig`, `host`, `ping`, `traceroute`, `tracert`,
  `ipconfig`/`ifconfig`, `ip`, `netstat`/`ss`, `arp`, `route`, port/host scans
  (`nmap`, `nc`, `telnet`), packet capture.
- Anything touching security or network setup: antivirus/EDR, firewall, VPN,
  proxy, certificates, DNS settings, hosts file, Windows Defender, group policy.
- Credential access: reading or listing credential stores (Git Credential
  Manager, keychains, browser data), SSH keys, tokens.
- Privilege escalation or system changes: `sudo`, `runas`, system-wide installs,
  services, scheduled tasks, startup items.
- Downloading or running unknown binaries/scripts (`curl | sh`, random installers),
  tunnels (ngrok, etc.), uploading project or system data to external services.

Allowed: normal project work inside this repo — reading/editing project files,
git operations on this repo, and the project's own npm/build/test commands.
