const { expect } = require("chai");
require("ts-node/register/transpile-only");
const { isExpectedDownloadFailure, isOwnerFailure } = require("../src/core/repository-failure-status");

describe("download failure levels", () => {
  it("treats owner access and quota failures as expected, bugs and outages as errors", () => {
    for (const code of ["token_expired", "repo_not_found", "repo_not_accessible", "branch_not_found", "quota_storage_limit"])
      expect(isExpectedDownloadFailure(code), code).to.equal(true);
    for (const code of ["github_unavailable", "upstream_error", "storage_write_size_mismatch", "Cannot read properties of undefined", undefined])
      expect(isExpectedDownloadFailure(code), String(code)).to.equal(false);
    expect(isOwnerFailure("quota_storage_limit")).to.equal(false);
  });
});
