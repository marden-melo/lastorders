# Security

Please report vulnerabilities in private, through [Report a vulnerability](https://github.com/marden-melo/lastorders/security/advisories/new), and not in a public issue.

Fixes go into the latest version.

lastorders runs the command you give it, with your permissions and your environment, and sends plain GET requests to it. It refuses a URL that leads to another computer, follows no redirect, and sends nothing anywhere else.

At the end it kills everything that the command started and is still running. If that includes a database, use one that you can lose.

The report repeats your command. A password written in it, as in `docker run -e PASSWORD=...`, goes along.

When it can't test a server, it shows the last lines that the server printed. Think about what is in them before you make a CI log public.
