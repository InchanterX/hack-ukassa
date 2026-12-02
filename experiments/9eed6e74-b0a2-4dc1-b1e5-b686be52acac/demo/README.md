# Confirmed plan generation and MCP demo

See `../PROTOTYPE.md` for method, evidence and final public B + Live procedure.
The image serves HTTP on `0.0.0.0:8080` as UID 10001; `/health` returns 200.
Use one worker; state is ephemeral. Public deployments require explicitly configured
`PUBLIC_ORIGIN` and `INTEGRATOR_API_KEY`, plus a runtime model key for Live.
Forwarded headers are not trusted. Do not copy deployment secrets into source.

Optional interactive local run from this directory, with environment variables
already supplied by your runtime secret mechanism (`PUBLIC_ORIGIN` must be
`http://localhost:8080` for this example):

```sh
docker build -t generation-demo .
docker run --rm --init -p 127.0.0.1:8080:8080 --env PUBLIC_ORIGIN --env INTEGRATOR_API_KEY --env LLM_API_KEY --env DEEPSEEK_API_KEY generation-demo
```

Open `http://localhost:8080`; stop the container after use. This optional command
runs until stopped and is not a mandatory check or evidence of public HTTPS.
Fake needs no model key. Missing operator configuration deliberately disables login.
The separate `mcp_scenario.py` terminates within 90 seconds and validates outgoing
arguments against the endpoint's advertised schemas; run it only against a plan
already reviewed and confirmed by the operator.
