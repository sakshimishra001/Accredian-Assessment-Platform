// MOCKED wiring test: does the Cloud SQL Node connector route its credential requests through an
// ExternalAccountClient (the Workload Identity Federation client the Vercel guide uses)?
// The subject-token supplier stands in for getVercelOidcToken(); it records the call and throws,
// so NO request ever reaches Google and no real token exists. Authentication itself is NOT tested.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Connector, AuthTypes, IpAddressTypes } from "@google-cloud/cloud-sql-connector";
import { ExternalAccountClient } from "google-auth-library";

test("MOCKED: connector asks the WIF subject-token supplier for a token (no network)", async () => {
  let supplierCalls = 0;
  const auth = ExternalAccountClient.fromJSON({
    type: "external_account",
    audience: "//iam.googleapis.com/projects/000000000000/locations/global/workloadIdentityPools/example-pool/providers/example-provider",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/example@example-project.iam.gserviceaccount.com:generateAccessToken",
    subject_token_supplier: {
      getSubjectToken: async () => {
        supplierCalls++;
        throw new Error("MOCK: no Vercel OIDC token in this test");
      },
    },
  });
  assert.ok(auth, "ExternalAccountClient.fromJSON accepted the Vercel-style config with subject_token_supplier");

  const connector = new Connector({ auth });
  let error;
  try {
    await connector.getOptions({ instanceConnectionName: "example-project:asia-south1:example-instance", ipType: IpAddressTypes.PUBLIC, authType: AuthTypes.IAM });
  } catch (e) {
    error = e;
  } finally {
    connector.close();
  }
  assert.ok(error, "getOptions failed as expected without a real token");
  assert.ok(supplierCalls >= 1, `supplier was invoked (calls=${supplierCalls})`);
  assert.match(String(error?.message ?? error), /MOCK: no Vercel OIDC token/);
});
