FROM python:3.12.8-alpine@sha256:ba13ef990f6e5d13014e9e8d04c02a8fdb0fe53d6dccf6e19147f316e6cc3a84
WORKDIR /probe
COPY plan.py test_plan.py ./
USER 10001
CMD ["python", "test_plan.py"]
