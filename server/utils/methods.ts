import { literal, Op } from "sequelize";
import Block from "../schemes/Block";
import axios from "axios";
import { config, log } from "./utils";
import { get_blocks_details, get_info, get_mining_history, getbalance } from "./pdcd";
import BigNumber from "bignumber.js";
import Transaction from "../schemes/Transaction";
import Pool from "../schemes/Pool";
import { io } from "../server";
import { blockInfo, lastBlock, state } from "./states";
import { Socket } from "socket.io";
import { lastBlocksStart } from "../../src/utils/pure";

interface getBlocksDetailsParams {
    start: number;
    count: number;
}

function mapDaemonBlockDetails(block: any) {
    const isProofOfStake = String(block.type) === "0";
    const txCount = block.tr_count ?? (Array.isArray(block.transactions_details) ? block.transactions_details.length : 0);
    return {
        height: block.height,
        timestamp: isProofOfStake ? block.actual_timestamp : block.timestamp,
        total_txs_size: block.total_txs_size,
        block_tself_size: block.block_tself_size,
        block_cumulative_size: block.block_cumulative_size,
        tr_count: txCount,
        tx_id: block.id,
        type: String(block.type),
    };
}

/** Tip height from indexer or daemon getinfo (daemon height is last+1). */
export async function resolveLastBlockHeight(): Promise<number> {
    const indexed = Number(lastBlock?.height);
    const daemonHeight = Number(blockInfo?.height);
    const daemonLast = Number.isFinite(daemonHeight) && daemonHeight > 0 ? daemonHeight - 1 : -1;
    let tip = Math.max(Number.isFinite(indexed) ? indexed : -1, daemonLast);

    if (tip < 0) {
        const row = await Block.findOne({
            attributes: ["height"],
            order: [["height", "DESC"]],
        });
        tip = row?.height ?? -1;
    }

    return tip;
}

export async function getLastBlocks(count: number) {
    const tip = await resolveLastBlockHeight();
    if (tip < 0) return [];
    const start = lastBlocksStart(tip, count);
    return getBlocksDetails({ start, count });
}

export async function getBlocksDetails(params: getBlocksDetailsParams) {
    const { start, count } = params;

    const result = await Block.findAll({
        attributes: [
            'height',
            [literal(`CASE WHEN type = '0' THEN actual_timestamp ELSE timestamp END`), 'timestamp'],
            'base_reward',
            'blob',
            'block_cumulative_size',
            'block_tself_size',
            'cumulative_diff_adjusted',
            'cumulative_diff_precise',
            'difficulty',
            'effective_fee_median',
            'tx_id',
            'is_orphan',
            'penalty',
            'prev_id',
            'summary_reward',
            'this_block_fee_median',
            'actual_timestamp',
            'total_fee',
            'total_txs_size',
            'tr_count',
            'type',
            'miner_text_info',
            'already_generated_coins',
            'object_in_json',
            'pow_seed'
        ],
        where: {
            height: {
                [Op.gte]: start,
                [Op.lt]: start + count,
            }
        },
        order: [['height', 'ASC']],
        limit: count
    });

    const byHeight = new Map<number, Record<string, unknown>>();
    for (const row of result) {
        const json = row.toJSON() as { height?: number };
        if (json.height == null) continue;
        byHeight.set(Number(json.height), json as Record<string, unknown>);
    }

    // Live tip can be ahead of the indexer. Fill gaps from the daemon so the
    // stream can show the chain tip instead of stopping at database_height.
    if (byHeight.size < count) {
        try {
            const response = await get_blocks_details(start, count);
            const blocks = response.data?.result?.blocks;
            if (Array.isArray(blocks)) {
                for (const block of blocks) {
                    const height = Number(block.height);
                    if (!Number.isFinite(height) || byHeight.has(height)) continue;
                    byHeight.set(height, mapDaemonBlockDetails(block));
                }
            }
        } catch (error) {
            log(`getBlocksDetails daemon fallback failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return [...byHeight.values()]
        .sort((left, right) => Number(left.height) - Number(right.height))
        .slice(0, count);
}

export async function getVisibilityInfo() {
    const result = {
        amount: 0,
        percentage: 0,
        balance: 0,
        unlocked_balance: 0,
        apy: 0,
        pdc_burned: state.pdcBurned ?? 0,
        pos_value: 0,
    }

    try {
        const dayAgo = Math.floor(Date.now() / 1000) - 86400;
        result.pos_value = await Block.count({
            where: {
                type: "0",
                actual_timestamp: {
                    [Op.gt]: dayAgo
                }
            }
        });

        const info = await get_info();
        const daemon = info.data?.result;
        if (daemon?.pos_difficulty && daemon?.total_coins && daemon.total_coins !== "0") {
            const posDiff = new BigNumber(daemon.pos_difficulty);
            const totalCoins = new BigNumber(daemon.total_coins);
            const divider = new BigNumber(176.3630);
            const stakedPercentage = new BigNumber(0.55)
                .multipliedBy(posDiff.dividedBy(totalCoins))
                .dividedBy(divider)
                .multipliedBy(100);
            result.percentage = parseFloat(stakedPercentage.toFixed(4));
            result.amount = totalCoins.dividedBy(100).multipliedBy(stakedPercentage).integerValue(BigNumber.ROUND_HALF_UP).toNumber();
        }

        if (config.enableVisibilityInfo && config.auditable_wallet?.api) {
            const [res1, res2] = await axios.all([
                getbalance(),
                get_mining_history()
            ]);

            result.balance = res1.data.result.balance;
            result.unlocked_balance = res1.data.result.unlocked_balance;

            const stakedNumber = new BigNumber(result.amount).dividedBy(new BigNumber(10 ** 12)).toNumber();
            if (stakedNumber > 0) {
                result.apy = 1440 * 365 / stakedNumber * 100;
            }
        }
    } catch (error) {
        log(`getVisibilityInfo() ERROR ${error}`)
    }
    return JSON.stringify(result)
}

export async function getMainBlockDetails(id: string) {
    const block = await Block.findOne({
        where: { tx_id: id }
    });

    if (block) {

        const nextBlock = await Block.findOne({
            where: {
                height: {
                    [Op.gt]: block.height
                }
            },
            order: [['height', 'ASC']]
        });

        if (nextBlock) {
            block.setDataValue('nextBlock', nextBlock.tx_id);
        }

        const transactions = await Transaction.findAll({
            where: { keeper_block: block.height }
        });

        block.setDataValue('transactions_details', transactions.map(e => e.toJSON()));

        return block.toJSON();
    }
}

export async function getTxPoolDetails(count: number) {
    // When count is 0, retrieve all records ordered by timestamp DESC
    const result = count === 0
        ? await Pool.findAll({
            attributes: ['blob_size', 'fee', 'id', 'timestamp', 'tx_id'],
            order: [['timestamp', 'DESC']]
        })
        : await Pool.findAll({
            attributes: [
                'blob_size',
                'fee',
                'id',
                'timestamp',
                'tx_id',
                [literal('false'), 'isNew'] // Adding a literal false as "isNew"
            ],
            order: [['timestamp', 'DESC']],
            limit: count || 500
        });

    if (!result.length) return [];

    // Dedupe by tx_id (legacy non-unique pool rows / daemon list quirks)
    const seen = new Set<string>();
    const deduped = [];
    for (const row of result) {
        const txId = row.tx_id;
        if (txId && seen.has(txId)) continue;
        if (txId) seen.add(txId);
        deduped.push(row);
    }
    return deduped;
}

export const emitSocketInfo = async (socket?: Socket) => {
    if (config.websocket.enabled_during_sync && lastBlock) {
        blockInfo.lastBlock = lastBlock.height

        const emitter = socket || io;

        emitter.emit('get_info', JSON.stringify(blockInfo));
        emitter.emit('get_visibility_info', await getVisibilityInfo());
    }
}