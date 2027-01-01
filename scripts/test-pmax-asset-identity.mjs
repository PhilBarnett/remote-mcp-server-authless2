import test from "node:test";
import assert from "node:assert/strict";
import { pmaxAssetGroupAccessAllowed } from "../src/tools/pmax-asset-identity.ts";

const existing = {
	customerId: "6610097637", productId: 1301, campaignLabel: "ZipGrip",
	campaignId: "24223451940", assetGroupId: "6745778074",
	expectedName: "ZipGrip product", actualName: "ZipGrip blinds",
	campaignStatus: "PAUSED", assetGroupStatus: "ENABLED",
	requirePaused: true, allowExistingZipGrip: true,
};
test("exact existing group can receive asset links under a deliberately paused parent", () => {
	assert.equal(pmaxAssetGroupAccessAllowed(existing), true);
	assert.equal(pmaxAssetGroupAccessAllowed({...existing, assetGroupStatus: "PAUSED"}), true);
});
test("existing compatibility is opt-in and bound to verified identities", () => {
	for (const invalid of [
		{allowExistingZipGrip: false}, {customerId: "0000000000"}, {productId: 1302},
		{campaignLabel: "Other"}, {campaignId: "24223451941"}, {assetGroupId: "6745778075"},
		{actualName: "ZipGrip legacy"},
	]) assert.equal(pmaxAssetGroupAccessAllowed({...existing, ...invalid}), false);
});
test("enabled parent cannot receive guarded links; read-only inspection may inspect it", () => {
	assert.equal(pmaxAssetGroupAccessAllowed({...existing, campaignStatus: "ENABLED"}), false);
	assert.equal(pmaxAssetGroupAccessAllowed({...existing, campaignStatus: "ENABLED", requirePaused: false}), true);
	for (const bad of ["REMOVED", "UNKNOWN", undefined]) {
		assert.equal(pmaxAssetGroupAccessAllowed({...existing, campaignStatus: bad, requirePaused: false}), false);
		assert.equal(pmaxAssetGroupAccessAllowed({...existing, assetGroupStatus: bad, requirePaused: false}), false);
	}
});
test("normal bootstrap and new product link precondition remains both paused", () => {
	const fresh = {...existing, productId: 1302, campaignLabel: "Other",
		campaignId: "12345", assetGroupId: "34567", expectedName: "Other product",
		actualName: "Other product", allowExistingZipGrip: true, assetGroupStatus: "PAUSED"};
	assert.equal(pmaxAssetGroupAccessAllowed(fresh), true);
	assert.equal(pmaxAssetGroupAccessAllowed({...fresh, assetGroupStatus: "ENABLED"}), false);
	assert.equal(pmaxAssetGroupAccessAllowed({...fresh, campaignStatus: "ENABLED"}), false);
	assert.equal(pmaxAssetGroupAccessAllowed({...fresh, actualName: "ZipGrip blinds"}), false);
});
