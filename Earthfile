VERSION 0.8

release-publish-npm-oidc:
  LOCALLY
  ARG EARTHLY_PUSH
  IF [ "$EARTHLY_PUSH" = "true" ]
    RUN env -u EARTHLY_PUSH node scripts/ci/publish-npm-packages.ts
  END
