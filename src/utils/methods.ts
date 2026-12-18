import { chartRequestNames } from "./constants";

const PORT = process.env.SERVER_PORT || "3000";
const SSR_API_ORIGIN = (process.env.EXPLORER_API_ORIGIN || `http://localhost:${PORT}`).replace(/\/$/, "");

async function postFetch(path: string, body: Object) {
    return await fetch(path, {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
    });
}

class Fetch {
    static readonly proxyPath = typeof window === "undefined" ? `${SSR_API_ORIGIN}/api` : "/api";

    static async getInfo() {
        return await fetch(this.proxyPath + "/get_info").then(res => res.json());
    }

    static async getExplorerStatus() {
        return await fetch(this.proxyPath + "/explorer_status").then(res => res.json());
    }

    static async getBlockDetails(page: number, blocksAmount: number) {
        return await fetch(this.proxyPath + `/get_blocks_details/${page}/${blocksAmount}`).then(res => res.json());
    }

    static async getLastBlocks(count?: number) {
        const path = count == null ? "/get_last_blocks" : `/get_last_blocks/${count}`;
        return await fetch(this.proxyPath + path).then(res => res.json());
    }

    static async getVisibilityInfo() {
        return await fetch(this.proxyPath + `/get_visibility_info`).then(res => res.json());
    }

    static async getAltBlocksInfo(offset: number, amount: number) {
        return await fetch(this.proxyPath + `/get_alt_blocks_details/${offset}/${amount}`).then(res => res.json());
    }

    static async getAliases(offset: number, amount: number, premiumOnly: boolean, search?: string) {
        return await fetch(
            this.proxyPath + `/get_aliases/${offset}/${amount}/${search || "all"}/${premiumOnly ? "premium" : "all"}`
        ).then(res => res.json());
    }

    static async getBlockInfo(hash: string, alt: boolean = false) {
        return await fetch(this.proxyPath + `/${alt ? "get_alt_block_details" : "get_main_block_details"}/${hash}`).then(res => res.json());
    }

    static async getHashByHeight(height: number): Promise<string | null> {
        if (height === -1) return "";
        
        const result = await this.getBlockDetails(height, 1);
        if (result.success === false) return null;
        if (!(result instanceof Array)) return null;

        const hash = result[0]?.tx_id;

        if (typeof hash !== "string") return "";

        return hash;
    }

    static async getTransaction(hash: string) {
        return await fetch(this.proxyPath + `/get_tx_details/${hash}`).then(res => res.json());
    }

    static async searchById(id: string) {
        return await fetch(this.proxyPath + `/search_by_id/${id}`).then(res => res.json());
    }

    static async getChartData(chartId: string, offset: number) {
        const chartRequestName = chartRequestNames[chartId];
        if (!chartRequestName) return undefined;
        return await fetch(this.proxyPath + `/get_chart/${chartRequestName}/${offset}`).then(res => res.json());
    }

    static async getWhitelistedAssets(offset: number, count: number, searchText: string) {
        return await fetch(this.proxyPath + `/get_whitelisted_assets/${offset}/${count}?search=${searchText}`).then(res => res.json());
    }

    static async getAssets(offset: number, count: number, searchText: string) {
        return await fetch(this.proxyPath + `/get_assets/${offset}/${count}?search=${searchText}`).then(res => res.json());
    }

    static async getOutInfo(amount: number, index: number) {
        return await fetch(this.proxyPath + "/get_out_info/" + amount + "/" + index).then(res => res.json());
    }

    static async getTxByKeyimage(image: string) {
        return await fetch(this.proxyPath + "/get_tx_by_keyimage/" + image).then(res => res.json());
    }

    static async getPrice() {
        return await fetch(this.proxyPath + "/price").then(res => res.json());
    }

    static async getAssetDetails(assetId: string) {
        return await fetch(this.proxyPath + "/get_asset_details/" + assetId + "/").then(res => res.json());
    }

    static async getAssetsCount() {
        return await fetch(this.proxyPath + "/get_assets_count").then(res => res.json());
    }

    static async getAliasesCount() {
        return await fetch(this.proxyPath + "/get_aliases_count").then(res => res.json());
    }

    static async getNodeMap() {
        return await fetch(this.proxyPath + "/node_map").then(res => res.json());
    }

    static async getNodeHealth() {
        return await fetch(this.proxyPath + "/node_health").then(res => res.json());
    }

    static async getBridgeStatus() {
        return await fetch(this.proxyPath + "/bridge_status").then(res => res.json());
    }

    static async getBridgeArqxStatus() {
        return await fetch(this.proxyPath + "/bridge_arqx_status").then(res => res.json());
    }

    static async getBridgePdcxStatus() {
        return await fetch(this.proxyPath + "/bridge_pdcx_status").then(res => res.json());
    }

    static async getBridgeArqxHistory(limit = 50, type: "all" | "mint" | "burn" = "all") {
        const q = new URLSearchParams({
            limit: String(limit),
            type,
        });
        return await fetch(this.proxyPath + `/bridge_arqx_history?${q}`).then(res => res.json());
    }

    static async getBridgePdcxHistory(limit = 50, type: "all" | "mint" | "burn" = "all") {
        const q = new URLSearchParams({
            limit: String(limit),
            type,
        });
        return await fetch(this.proxyPath + `/bridge_pdcx_history?${q}`).then(res => res.json());
    }

    static async getPdcMarket() {
        return await fetch(this.proxyPath + "/pdc_market").then(res => res.json());
    }

    static async getBridgeDepositByTxid(txid: string) {
        const q = encodeURIComponent(txid.trim());
        return await fetch(this.proxyPath + `/bridge_deposit_by_txid?txid=${q}`).then(res => res.json());
    }

    static async getBridgeHistory(limit = 50, type: "all" | "mint" | "burn" = "all") {
        const q = new URLSearchParams({
            limit: String(limit),
            type,
        });
        return await fetch(this.proxyPath + `/bridge_history?${q}`).then(res => res.json());
    }

    static async getTxPoolInfo(count: number) {
        return await fetch(this.proxyPath + `/get_tx_pool_details/${encodeURIComponent(count)}`).then(res => res.json());
    }

    static async getAssetsPriceRates(assetsIds: string[]){
        try {
            const response = await postFetch(
                this.proxyPath + `/get_assets_price_rates`,
                { assetsIds },
            );
            const contentType = response.headers.get("content-type") || "";
            if (!response.ok || !contentType.includes("application/json")) {
                return { success: false };
            }
            return await response.json();
        } catch {
            return { success: false };
        }
    }
    
    static async getMatrixAddresses(page: string, items:string){
        return await fetch(this.proxyPath + `/get_matrix_addresses/?page=${page}&items=${items}`,).then((res) => res.json());
    }
}

export default Fetch;