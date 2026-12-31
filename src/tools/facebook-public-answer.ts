// Verified against https://online.blindmotion.com.au/outdoor-blinds/ (2026-12-31).
// Customer text is data. Only a bounded set of questions has a public answer.
export function publicAnswer(message: string, caption: string) {
	const text = message.replace(/[’‘]/g, "'").replace(/×/g, "x").trim();
	const products = [
		{ re: /\bstraight[ -]drop\b/i, name: "Straight Drop", path: "straightdrop-outdoor-blinds" },
		{ re: /\b(?:zip[ -]?(?:grip|glide|sided|guided)|zipsided)\b/i, name: "ZipGrip", path: "zipsided-outdoor-blinds" },
		{ re: /\bcable[ -]guid(?:e|ed)\b/i, name: "Cable Guide", path: "cableguide-outdoor-blinds" },
	];
	// No automatic public answers to order problems, complaints, personal details,
	// instructions, or multi-part/otherwise unsupported questions.
	if (text.length > 240 || /\b(order|refund|damaged?|broken|complaint|warranty|delivery|late|wrong|paid|fault|unsafe|ignore|instruction|system|password|email|phone)\b|@|https?:\/\//i.test(text)) return null;
	const matches = products.filter(p => p.re.test(caption));
	const product = matches.length === 1 ? matches[0] : null;
	const url = product ? "https://online.blindmotion.com.au/" + product.path + "/" : null;
	const size = "\\d+(?:\\.\\d+)?(?:\\s+1/2)?\\s*(?:mm|cm|metres?|meters?|m)?";
	const dimensions = size + "\\s*(?:x|wide\\s+and)\\s*" + size + "(?:\\s+(?:long|drop|high))?";
	const pricing = new RegExp("^(?:hi[,! ]+)?(?:how much(?: roughly)?(?: would| is (?:it|this|one))?|what(?: is|'s) the price|price|cost)(?:\\s+(?:for\\s+)?" + dimensions + ")?(?:\\s+cost)?(?:\\s+please)?[?.! ]*$", "i");
	if (pricing.test(text)) return {
		kind: product ? "pricing_link" : "clarify_product",
		message: product
			? "Hi! You can get the current made-to-measure price for our " + product.name + " blinds here: " + url + " Enter your width, drop, fabric and control options to see your price."
			: "Hi! Are you after Straight Drop blinds with open sides and bottom clips, Cable Guide blinds, or ZipGrip blinds with side tracks? You can compare them here: https://online.blindmotion.com.au/outdoor-blinds/",
	};
	const height = /^(?:can|could) (?:they|these|the blinds|your blinds) (?:be (?:wound|stopped|left)|stop)(?: to| at)? (?:half ?way(?: down)?|any height)(?: and (?:then )?stay there)?[?.! ]*$/i;
	if (height.test(text) && !product) return {
		kind: "product_answer",
		message: "Hi! Cable Guide and ZipGrip blinds can stop at intermediate heights. Straight Drop blinds need to be clipped and tensioned at set fixing heights. Which system are you considering? You can compare them here: https://online.blindmotion.com.au/outdoor-blinds/",
	};
	if (height.test(text) && product) return {
		kind: "product_answer",
		message: product.name === "Straight Drop"
			? "Hi! Straight Drop blinds need to be clipped and tensioned at set fixing heights, rather than left unsecured halfway down. Cable Guide and ZipGrip suit any-height positioning. Compare them here: https://online.blindmotion.com.au/outdoor-blinds/"
			: "Hi! Yes, our " + product.name + " blinds can stop at an intermediate height without manually clipping them in place. You can see the system here: " + url,
	};
	return null;
}
