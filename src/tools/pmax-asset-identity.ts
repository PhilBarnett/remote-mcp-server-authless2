/**
 * Match the originally created one-product asset group, or the exact existing
 * Blindmotion ZipGrip group approved for read-only inspection and asset linking.
 * This does not authorize any campaign or child status mutation.
 */
export function pmaxAssetGroupAccessAllowed(input: {
	customerId: string;
	productId: number;
	campaignLabel: string;
	campaignId: string;
	assetGroupId: string;
	expectedName: string;
	actualName: string | undefined;
	campaignStatus: string | undefined;
	assetGroupStatus: string | undefined;
	requirePaused: boolean;
	allowExistingZipGrip: boolean;
}): boolean {
	const exactExistingZipGrip =
		input.allowExistingZipGrip &&
		input.customerId === "6610097637" &&
		input.productId === 1301 &&
		input.campaignLabel === "ZipGrip" &&
		input.campaignId === "24223451940" &&
		input.assetGroupId === "6745778074" &&
		input.actualName === "ZipGrip blinds";
	if (input.actualName !== input.expectedName && !exactExistingZipGrip) return false;
	if (
		!["PAUSED", "ENABLED"].includes(input.campaignStatus ?? "") ||
		!["PAUSED", "ENABLED"].includes(input.assetGroupStatus ?? "")
	) return false;
	if (!input.requirePaused) return true;
	return input.campaignStatus === "PAUSED" &&
		(input.assetGroupStatus === "PAUSED" ||
			(exactExistingZipGrip && input.assetGroupStatus === "ENABLED"));
}
