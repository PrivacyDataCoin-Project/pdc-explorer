export function mapDaemonBlockDetails(block: Record<string, unknown>) {
    const isProofOfStake = String(block.type) === "0";
    const txCount = block.tr_count ?? (
        Array.isArray(block.transactions_details) ? block.transactions_details.length : 0
    );
    return {
        height: block.height,
        timestamp: isProofOfStake ? block.actual_timestamp : block.timestamp,
        difficulty: block.difficulty,
        base_reward: block.base_reward,
        total_txs_size: block.total_txs_size,
        block_tself_size: block.block_tself_size,
        block_cumulative_size: block.block_cumulative_size,
        tr_count: txCount,
        tx_id: block.id,
        type: String(block.type),
    };
}
