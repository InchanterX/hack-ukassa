# MCP demo: origin repair

See the parent `PROTOTYPE.md` for reproduction, evidence and limitations. The
Dockerfile serves the app on port 8080 as UID 10001. Configure `PUBLIC_ORIGIN`
to the exact public HTTPS origin when behind a Gateway, and restrict direct
backend access. Forwarded headers are not trusted. `INTEGRATOR_API_KEY` is a
separate secret required for operator login; never commit its value. State is
in-memory and requires a single worker.

Optional local run, from this directory:

```sh
docker build -t origin-demo .
docker run --rm -p 8080:8080 origin-demo
```

Stop the container after use. This local HTTP launch is not a public HTTPS test.
