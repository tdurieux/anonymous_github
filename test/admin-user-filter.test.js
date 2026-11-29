const { expect } = require("chai");
require("ts-node/register/transpile-only");
const { adminUserFilter } = require("../src/server/routes/admin");

describe("admin user lookup", () => {
  it("looks a user up by _id only when asked with id:", () => {
    const hex = "0123456789abcdef01234567";
    // A 24-hex GitHub login is a username, never another account's _id.
    expect(adminUserFilter(hex)).to.deep.equal({ username: hex });
    expect(adminUserFilter("id:" + hex)).to.deep.equal({ _id: hex });
    expect(adminUserFilter("id:not-an-id")).to.deep.equal({ username: "id:not-an-id" });
    expect(adminUserFilter("alice")).to.deep.equal({ username: "alice" });
  });
});
