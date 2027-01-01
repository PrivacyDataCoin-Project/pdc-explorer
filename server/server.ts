import "dotenv/config";
import express from "express";
import http from "http";
import { Server } from "socket.io";
import axios from "axios";
import exceptionHandler from "./exceptionHandler";
import path from "path";
import initDB from "./database/initdb";
import sequelize from "./database/sequelize";
import { log, config, PDC_ASSET_ID, parseComment, parseTrackingKey, decodeString, nativeCoinAsset } from "./utils/utils";
import { blockInfo, lastBlock, setLastBlock, state, setState, setBlockInfo, PriceData, readDaemonVersion } from "./utils/states";
import { emitSocketInfo, getBlocksDetails, getLastBlocks, getMainBlockDetails, getTxPoolDetails, getVisibilityInfo } from "./utils/methods";
import AltBlock from "./schemes/AltBlock";
import Transaction from "./schemes/Transaction";
import OutInfo, { IOutInfo } from "./schemes/OutInfo";
import Block, { IBlock } from "./schemes/Block";
import Alias from "./schemes/Alias";
import Chart, { IChart } from "./schemes/Chart";
import { get_all_pool_tx_list, get_alt_blocks_details, get_blocks_details, get_info, get_out_info, get_pool_txs_details, get_tx_details } from "./utils/pdcd";
import { getNodeMap } from "./utils/nodeMap";
import { getNodeHealth } from "./utils/nodeHealth";
import { getCachedBridgeStatus } from "./utils/bridgeStatusCache";
import { fn, literal, Op, Sequelize } from "sequelize";
import Pool from "./schemes/Pool";
import Asset, { IAsset } from "./schemes/Asset";
import { ITransaction } from "./schemes/Transaction";
import BigNumber from "bignumber.js";
import next from "next";
import { rateLimit } from 'express-rate-limit';
import bodyParser from 'body-parser';
import { syncHistoricalPrice, syncLatestPrice } from "./services/pdcPrice.service";
import PdcPrice from "./schemes/PdcPrice";
import cron from "node-cron";
import syncService from "./services/sync.service.ts";
import {
    parseChainMainHint,
    parseTxPoolAddHints,
    startZmqDaemonSubscriber,
} from "./services/zmqDaemon.service";
import {
    blocksLimit,
    lastBlocksCount,
    burnedPdcFromAtomic,
    escapeLike,
    formatTotalCoinsDisplay,
    oraclePricesUsdUrl,
    readOracleBookPrice,
    readTotalCoinsAtomic,
    txIdFromKeyimageLookup,
    utcDayStartSeconds,
} from "../src/utils/pure";

// @ts-ignore
const __dirname = import.meta.dirname;
const dev = process.env.NODE_ENV !== 'production';
const nextApp = next({ dev, webpack: true });

const handle = nextApp.getRequestHandler();

const app = express();
const server = http.createServer(app);

export const io = new Server(server, { transports: ['websocket', 'polling'] });


const requestsLimiter = rateLimit({
    windowMs: 5 * 1000,
    limit: 1,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
});

let dbInited = false;

(async () => {
    await initDB();
    await sequelize.authenticate();
    await sequelize.sync();

    dbInited = true;
})();

async function waitForDb() {
    while (!dbInited) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

(async () => {

    await waitForDb();
    await syncLatestPrice();
    syncHistoricalPrice(); // async

    io.engine.on('initial_headers', (headers, req) => {
        headers['Access-Control-Allow-Origin'] = config.frontend_api
    })

    io.engine.on('headers', (headers, req) => {
        headers['Access-Control-Allow-Origin'] = config.frontend_api
    });

    await nextApp.prepare();


    app.use(express.static('dist'));
    app.use(function (req, res, next) {
        res.header('Access-Control-Allow-Origin', '*')
        res.header(
            'Access-Control-Allow-Headers',
            'Origin, X-Requested-With, Content-Type, Accept'
        )
        next()
    })
    app.use(express.static(path.resolve(__dirname, "../build/")));

    app.use(bodyParser.json());

    app.use([
        "/api/find_outs_in_recent_blocks"
    ], requestsLimiter);

    // app.use("*", (req, res, next) => {
    //     console.log(`Request path: ${req.path}`);
    //     next();

    // });

    // SEC-003: never accept private viewkey via query string (logs, Referer, history).
    app.get('/api/find_outs_in_recent_blocks', exceptionHandler(async (_req, res) => {
        return res.status(405).json({
            error: 'Use POST /api/find_outs_in_recent_blocks with JSON body { address, viewkey, limit }',
        });
    }));

    app.post('/api/find_outs_in_recent_blocks', exceptionHandler(async (req, res) => {
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
            address?: string;
            viewkey?: string;
            limit?: number | string;
        };
        const address = body.address;
        const viewkey = body.viewkey;

        if (typeof address !== "string" || address.length === 0 || address.length > 512) {
            return res.status(400).json({ error: 'Address is required' });
        }

        if (typeof viewkey !== "string" || viewkey.length === 0 || viewkey.length > 512) {
            return res.status(400).json({ error: 'Viewkey is required' });
        }

        const response = await axios({
            method: 'get',
            url: config.api,
            data: {
                method: 'find_outs_in_recent_blocks',
                params: {
                    "address": address,
                    "viewkey": viewkey,
                    "blocks_limit": blocksLimit(body.limit)
                }
            }
        })
        res.json(response.data)
    }));

    app.get(
        '/api/get_info/:flags',
        exceptionHandler(async (req, res) => {
            let flags = req.params.flags
            const response = await axios({
                method: 'get',
                url: config.api,
                data: {
                    method: 'getinfo',
                    params: { flags: parseInt(flags) }
                }
            })
            res.json(response.data)
        })
    );

    app.get('/api/get_asset_supply', exceptionHandler(async (req, res) => {
        const response = await axios({
            method: 'get',
            url: config.api,
            data: {
                method: 'get_asset_info',
                params: {
                    asset_id: req.query.asset_id || ""
                }
            },
        });

        res.json(response?.data?.result?.asset_descriptor?.current_supply || "Error fetching supply");
    }));

    app.get(
        '/api/get_total_coins',
        exceptionHandler(async (req, res) => {
            const response = await axios({
                method: 'get',
                url: config.api,
                data: {
                    method: 'getinfo',
                    params: { flags: parseInt("4294967295") }
                },
                transformResponse: [(data) => data],
            })

            const display = formatTotalCoinsDisplay(readTotalCoinsAtomic(String(response.data ?? "")));
            if (display === null) {
                res.status(502).send("Error");
                return;
            }
            res.send(display)
        })
    );

    app.get(
        '/api/get_main_block_details/:id',
        exceptionHandler(async (req, res) => {
            try {
                let id = req.params.id.toLowerCase()
                if (id) {
                    const result = await getMainBlockDetails(id);
                    return res.json(result || "Block not found");
                }

                res.status(400).json({ error: 'Invalid parameters' });
            } catch (error) {
                console.log(error);
                res.status(500).json({ error: error.message });

            }
        })
    );

    app.get('/api/ping', exceptionHandler(async (req, res) => {
        res.send('pong')
    }));

    async function fetchAllKnownAssets() {
        const dbAssets = await Asset.findAll({
            order: [['id', 'ASC']],
            raw: true,
        });

        let whitelistAssets: any[] = [nativeCoinAsset()];
        if (config.assets_whitelist_url) {
            try {
                const response = await axios({
                    method: 'get',
                    url: config.assets_whitelist_url,
                    timeout: 15000,
                });
                if (Array.isArray(response.data?.assets)) {
                    whitelistAssets = [nativeCoinAsset(), ...response.data.assets];
                }
            } catch (error) {
                console.log('Failed to load assets whitelist for all-assets merge', error);
            }
        }

        const byId = new Map<string, any>();
        for (const asset of whitelistAssets) {
            if (!asset?.asset_id) continue;
            byId.set(asset.asset_id, { ...asset, whitelisted: true });
        }
        for (const asset of dbAssets) {
            if (!asset?.asset_id || byId.has(asset.asset_id)) continue;
            byId.set(asset.asset_id, { ...asset, whitelisted: false });
        }

        const assets = [...byId.values()];
        assets.sort((left, right) => {
            if (left.asset_id === PDC_ASSET_ID) return -1;
            if (right.asset_id === PDC_ASSET_ID) return 1;
            if (left.whitelisted && !right.whitelisted) return -1;
            if (!left.whitelisted && right.whitelisted) return 1;
            return String(left.ticker || '').localeCompare(String(right.ticker || ''));
        });
        return assets;
    }

    function filterAssetsBySearch(assets: any[], searchText: string) {
        const query = String(searchText || '').trim();
        if (!query) return assets;
        const queryLower = query.toLowerCase();
        return assets.filter((asset) =>
            asset.ticker?.toLowerCase()?.includes(queryLower)
            || asset.full_name?.toLowerCase()?.includes(queryLower)
            || asset.asset_id === query
        );
    }

    app.get(
        '/api/get_assets/:offset/:count',
        exceptionHandler(async (req, res) => {
            const offset = parseInt(req.params.offset, 10) || 0;
            const count = parseInt(req.params.count, 10) || 0;
            const searchText = req.query.search || '';

            const assets = filterAssetsBySearch(await fetchAllKnownAssets(), String(searchText));
            return res.send(assets.slice(offset, offset + Math.max(count, 0)));
        })
    );

    app.get(
        "/api/get_historical_pdc_price",
        exceptionHandler(async (req, res) => {

            const target_timestamp = req.query.timestamp ? parseInt(req?.query?.timestamp as string) : null;

            if (!target_timestamp) {
                return res.json({
                    success: false,
                    data: 'invalid timestamp'
                })
            }

            const closestPrice = await PdcPrice.findOne({
                order: [[Sequelize.literal('ABS(timestamp - $targetTs)'), 'ASC']],
                bind: { targetTs: target_timestamp },
                raw: true,
            });

            if (!closestPrice) {
                return res.json({
                    success: false,
                    data: 'price not found (unexpected error)'
                });
            }

            res.json({
                success: true,
                data: {
                    timestamp: closestPrice.timestamp,
                    price: closestPrice.price,
                    src: closestPrice.src,
                    raw: closestPrice.raw
                }
            });
        })
    );

    const getWhitelistedAssets = async (offset, count, searchText) => {
        let allAssets = [];
        if (config.assets_whitelist_url) {
            const response = await axios({
                method: 'get',
                url: config.assets_whitelist_url
            });

            if (!response.data.assets) {
                throw new Error('Assets whitelist response not correct');
            }
            allAssets = response.data.assets;
        }

        allAssets.unshift(nativeCoinAsset());

        // Step 3: Filter the assets based on searchText
        const searchTextLower = searchText?.toLowerCase();
        const filteredAssets = allAssets.filter(asset => {
            return searchText
                ? (
                    asset.ticker?.toLowerCase()?.includes(searchTextLower) ||
                    asset.full_name?.toLowerCase()?.includes(searchTextLower)
                )
                : true;
        });

        // Step 4: Handle no search result in filtered assets
        if (filteredAssets.length > 0) {
            return filteredAssets.slice(offset, offset + count);
        } else {
            // Step 5: If no match found, try to fetch assets from the local database (using Sequelize)
            const dbAssets = await Asset.findAll({
                where: {
                    asset_id: searchText
                },
                limit: count,
                offset: offset
            });

            return dbAssets.map(asset => asset.toJSON());
        }
    };

    app.get(
        '/api/get_whitelisted_assets/:offset/:count',
        exceptionHandler(async (req, res) => {
            const offset = parseInt(req.params.offset, 10);
            const count = parseInt(req.params.count, 10);
            const searchText = req.query.search || '';

            const assets = await getWhitelistedAssets(offset, count, searchText);
            res.send(assets);
        })
    );

    app.get(
        '/api/get_aliases/:offset/:count/:search/:filter',
        exceptionHandler(async (req, res, next) => {
            const { offset, count, search, filter } = req.params;
            const limit = Math.min(parseInt(count), config.maxDaemonRequestCount);
            const parsedOffset = parseInt(offset);
            const searchTerm = escapeLike(search.toLowerCase());
            const premiumOnly = filter === 'premium';

            const whereClause: any = {
                enabled: true,
            };

            if (searchTerm !== 'all') {
                whereClause[Op.or] = [
                    Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('alias')), {
                        [Op.like]: `%${searchTerm.toLowerCase()}%`
                    }),
                    Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('address')), {
                        [Op.like]: `%${searchTerm.toLowerCase()}%`
                    }),
                    Sequelize.where(Sequelize.fn('LOWER', Sequelize.col('comment')), {
                        [Op.like]: `%${searchTerm.toLowerCase()}%`
                    }),
                ];
            }

            if (premiumOnly) {
                whereClause.alias = Sequelize.where(Sequelize.fn("CHAR_LENGTH", Sequelize.col("alias")), {
                    [Op.lte]: 5
                });
            }

            try {
                const aliasesRow = await Alias.findAll({
                    where: whereClause,
                    order: [['block', 'DESC']],
                    limit,
                    offset: parsedOffset,
                });
                const aliasesAddresses = aliasesRow.map((aliasRow) => aliasRow.address);
                let registeredAddresses: string[] = [];
                if (config.matrix_api_url) try {
                    const addressesHasMatrixConnectionResp = await axios({
                        method: "post",
                        url: config.matrix_api_url + "/get-addresses",
                        data: {
                            addresses: aliasesAddresses
                        },
                        transformResponse: [(data) => JSON.parse(data)],
                    });
                    const addresses = addressesHasMatrixConnectionResp.data.addresses;
                    registeredAddresses = addresses.filter((address) => address.registered === true).map(({ address }) => address);
                } catch (e) {
                    console.error(e)
                }
                const aliases = aliasesRow.map((aliasRow) => {
                    const hasMatrixConnection = registeredAddresses.includes(aliasRow.address);
                    aliasRow.dataValues.hasMatrixConnection = hasMatrixConnection;
                    return aliasRow
                })

                res.json(aliases.length > 0 ? aliases : []);
            } catch (error) {
                next(error);
            }
        })
    );

    async function fetchWhitelistedAssets() {
        if (!config.assets_whitelist_url) {
            return [];
        }
        const response = await axios({
            method: 'get',
            url: config.assets_whitelist_url
        });

        if (!response.data.assets) {
            throw new Error('Assets whitelist response not correct');
        }

        return response.data.assets;
    }

    app.get(
        '/api/get_assets_count',
        exceptionHandler(async (req, res) => {
            const whitelistedAssets = await fetchWhitelistedAssets();
            const whitelistedAssetsAmount = whitelistedAssets.length + 1;
            const assetsAmount = (await fetchAllKnownAssets()).length;

            return res.json({ assetsAmount, whitelistedAssetsAmount });
        }),
    );

    app.get(
        '/api/get_aliases_count',
        exceptionHandler(async (req, res) => {
            const aliasesAmount = await Alias.count({
                where: { enabled: true }
            });
            const premiumAliasesAmount = await Alias.count({
                where: {
                    [Op.and]: [
                        sequelize.where(
                            sequelize.fn(
                                'LENGTH',
                                sequelize.col('alias')
                            ),
                            {
                                [Op.lte]: 5
                            },
                        ),
                        { enabled: true }
                    ]
                }
            });
            return res.json({ aliasesAmount, premiumAliasesAmount });
        }),
    );

    interface AggregatedData {
        at: number;
        sum_trc?: number;
        bcs?: number;
        trc?: number;
        totalSize?: number;
        totalTrans?: number;
        totalD120?: number;
        totalH100?: number;
        totalH400?: number;
        maxDiff?: number;
        minDiff?: number;
        sumDiff?: number;
        count?: number;
        d?: number;
    }



    app.get('/api/get_chart/:chart/:offset', async (req, res) => {
        const { chart, offset } = req.params;
        const offsetRaw = parseInt(offset, 10);
        const offsetDate = Number.isFinite(offsetRaw) ? offsetRaw / 1000 : 0;

        if (!chart) {
            return res.status(400).json({ error: 'Invalid parameters' });
        }

        if (chart === 'AvgBlockSize') {
            console.log('loading AvgBlockSize');

            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [fn('avg', literal('"block_cumulative_size"::REAL')), 'bcs'],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });

            res.send(result);

        } else if (chart === 'AvgTransPerBlock') {
            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [fn('avg', literal('"tr_count"::REAL')), 'trc'],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });
            res.send(result);

        } else if (chart === 'hashRate') {
            console.time('hashRate');
            // Hybrid PoW/PoS: PoW blocks are only a share of the 60s target cadence.
            // Hourly hashrate = total PoW work in the bucket / 3600s (not avg(diff)/60,
            // which assumes every PoW block spans a full 60s of wall time).
            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [fn('sum', literal('("difficulty"::REAL / 3600.0)')), 'd120'],
                    [fn('sum', literal('("difficulty"::REAL / 3600.0)')), 'h100'],
                    [fn('sum', literal('("difficulty"::REAL / 3600.0)')), 'h400'],
                ],
                group: ['at'],
                where: {
                    type: '1',
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                order: [[literal('"at"'), 'ASC']],
                raw: true,
            });
            console.timeEnd('hashRate');
            res.send(result);

        } else if (chart === 'pos-difficulty') {
            // Aggregated data at 3600-second intervals
            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [
                        literal(
                            `CASE WHEN (MAX("difficulty"::NUMERIC) - AVG("difficulty"::NUMERIC)) > (AVG("difficulty"::NUMERIC) - MIN("difficulty"::NUMERIC)) THEN MAX("difficulty"::NUMERIC) ELSE MIN("difficulty"::NUMERIC) END`
                        ),
                        'd',
                    ],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    type: '0',
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });

            // Detailed data at 3600-second intervals using AVG
            const result1 = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [fn('avg', literal('"difficulty"::NUMERIC')), 'd'],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    type: '0',
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });

            console.log('pos-difficulty', result1.length, result.length);
            res.send({
                aggregated: result,
                detailed: result1,
            });

        } else if (chart === 'pow-difficulty') {
            // Aggregated data at 3600-second intervals
            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [
                        literal(
                            `CASE WHEN (MAX("difficulty"::NUMERIC) - AVG("difficulty"::NUMERIC)) > (AVG("difficulty"::NUMERIC) - MIN("difficulty"::NUMERIC)) THEN MAX("difficulty"::NUMERIC) ELSE MIN("difficulty"::NUMERIC) END`
                        ),
                        'd',
                    ],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    type: '1',
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });

            // Detailed data at 3600-second intervals using AVG
            const result1 = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 3600)'),
                        'at',
                    ],
                    [fn('avg', literal('"difficulty"::REAL')), 'd'],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    type: '1',
                    actual_timestamp: {
                        [Op.gt]: offsetDate,
                    },
                },
                raw: true,
            });

            res.send({
                aggregated: result,
                detailed: result1,
            });

        } else if (chart === 'ConfirmTransactPerDay') {

            const dayStart = utcDayStartSeconds(offsetDate);

            // Group by day (86400-second intervals)
            const result = await Chart.findAll({
                attributes: [
                    [
                        literal('"actual_timestamp" - ("actual_timestamp" % 86400)'),
                        'at',
                    ],
                    [fn('sum', literal('"tr_count"::REAL')), 'sum_trc'],
                ],
                group: ['at'],
                order: [[literal('"at"'), 'ASC']],
                where: {
                    actual_timestamp: {
                        [Op.gt]: dayStart,
                    },
                },
                raw: true,
            });
            res.send(result);

        } else {
            res.status(400).json({ error: 'Invalid chart type' });
        }
    });


    app.get(
        '/api/get_tx_details/:tx_hash',
        exceptionHandler(async (req, res) => {
            try {
                const tx_hash = req.params.tx_hash.toLowerCase();

                if (tx_hash) {
                    // Fetching transaction details with associated block information using Sequelize
                    const transaction = await Transaction.findOne({
                        where: {
                            tx_id: tx_hash,
                            keeper_block: { [Op.ne]: null }
                        },
                    });


                    const transactionBlock = await Block.findOne({
                        where: { height: transaction?.keeper_block },
                    }).catch(() => null);


                    if (transaction && transactionBlock) {
                        const response = {
                            ...transaction.toJSON(),
                            block_hash: transactionBlock?.tx_id,
                            block_timestamp: transactionBlock?.timestamp,
                            last_block: lastBlock.height,
                        };

                        res.json(response);
                    } else {
                        const response = await get_tx_details(tx_hash);

                        const data = response.data;

                        if (data?.result?.tx_info) {
                            if (data.result.tx_info.ins && typeof data.result.tx_info.ins === 'object') {
                                data.result.tx_info.ins = JSON.stringify(data.result.tx_info.ins);
                            }

                            if (data.result.tx_info.outs && typeof data.result.tx_info.outs === 'object') {
                                data.result.tx_info.outs = JSON.stringify(data.result.tx_info.outs);
                            }

                            const blockRow = await Block.findOne({
                                where: { height: data.result?.tx_info?.keeper_block?.toString() },
                            });
                            const blockJson = blockRow?.toJSON() as { tx_id?: string; timestamp?: unknown } | undefined;

                            res.json({
                                ...data.result.tx_info,
                                block_hash: blockJson?.tx_id ?? null,
                                block_timestamp: blockJson?.timestamp ?? null,
                                last_block: lastBlock.height,
                            });
                        } else {
                            res.status(500).json({
                                message: `/get_tx_details/:tx_hash ${JSON.stringify(req.params)}`,
                            });
                        }
                    }
                } else {
                    res.status(500).json({
                        message: `/get_tx_details/:tx_hash ${JSON.stringify(req.params)}`,
                    });
                }
            } catch (error) {
                console.log(error);

                res.status(500).json({ error: error.message });
            }
        })
    );

    app.get(
        "/api/get_tx_by_keyimage/:id",
        exceptionHandler(async (req, res, next) => {
            const id = req.params.id.toLowerCase();

            try {
                // Find transactions where 'ins' column contains the keyimage
                const transactions = await Transaction.findAll({
                    where: {
                        ins: {
                            [Op.like]: `%"kimage_or_ms_id":"${id}"%`
                        }
                    }
                });

                // Iterate through each transaction to find the exact match within the 'ins' field
                for (const tx of transactions) {
                    try {
                        const ins = JSON.parse(tx.ins);
                        if (Array.isArray(ins) && ins.find(e => e.kimage_or_ms_id === id)) {
                            const txId = txIdFromKeyimageLookup(tx.tx_id);
                            if (txId) return res.json({ result: "FOUND", data: txId });
                        }
                    } catch (error) {
                        // Skip the transaction if there's an error parsing the 'ins' field
                    }
                }

                return res.json({ result: "NOT FOUND" });
            } catch (error) {
                next(error);
            }
        })
    );


    app.get(
        '/api/search_by_id/:id',
        exceptionHandler(async (req, res, next) => {
            const id = req.params.id.toLowerCase();

            if (!id) {
                return res.json({ result: 'NOT FOUND' });
            }

            try {
                // Search in the 'blocks' table
                let blockResult = await Block.findOne({ where: { tx_id: id } });
                if (blockResult) {
                    return res.json({ result: 'block' });
                }

                // Search in the 'alt_blocks' table
                let altBlockResult = await AltBlock.findOne({ where: { hash: id } });
                if (altBlockResult) {
                    return res.json({ result: 'alt_block' });
                }

                // Search in the 'transactions' table
                let transactionResult = await Transaction.findOne({ where: { tx_id: id } });
                if (transactionResult) {
                    return res.json({ result: 'tx' });
                }

                // Attempt to get transaction details from an external service
                try {
                    let response = await get_tx_details(id);
                    if (response.data.result) {
                        return res.json({ result: 'tx' });
                    }
                } catch (error) {
                    // Ignore the error and continue searching in the database
                }

                // Search in the 'aliases' table
                const likeId = `%${escapeLike(id)}%`;
                let aliasResult = await Alias.findOne({
                    where: {
                        enabled: true,
                        [Op.or]: [
                            { alias: { [Op.like]: likeId } },
                            { address: { [Op.like]: likeId } },
                            { comment: { [Op.like]: likeId } }
                        ]
                    },
                    order: [['block', 'DESC']],
                });

                if (aliasResult) {
                    return res.json({ result: 'alias' });
                }

                // If nothing is found
                return res.json({ result: 'NOT FOUND' });
            } catch (error) {
                console.log(error);

                next(error);
            }
        })
    );

    app.get(
        '/api/get_out_info/:amount/:i',
        exceptionHandler(async (req, res) => {
            const { amount, i } = req.params;
            const index = parseInt(i, 10);

            if (amount && !isNaN(index)) {
                const outInfo = await OutInfo.findOne({
                    where: {
                        amount: amount,
                        i: index,
                    },
                });

                if (!outInfo) {
                    const response = await get_out_info(amount, index);
                    res.json({ tx_id: response.data.result.tx_id });
                } else {
                    res.json(outInfo.toJSON());
                }
            } else {
                res.status(500).json({
                    message: `/get_out_info/:amount/:i ${req.params}`,
                });
            }
        })
    );

    app.get(
        '/api/get_info',
        exceptionHandler((_, res) => {
            blockInfo.lastBlock = lastBlock.height
            res.json(blockInfo);
        })
    );

    app.get(
        '/api/node_map',
        exceptionHandler(async (_req, res) => {
            const data = await getNodeMap();
            res.json({ success: true, data });
        })
    );

    app.get(
        '/api/node_health',
        exceptionHandler(async (_req, res) => {
            const data = await getNodeHealth();
            res.json({ success: true, data });
        })
    );

    app.get(
        '/api/bridge_status',
        exceptionHandler(async (_req, res) => {
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const data = await getCachedBridgeStatus(tradeBase);
                res.json({ success: true, data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch bridge status';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_arqx_status',
        exceptionHandler(async (_req, res) => {
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(`${tradeBase}/bridge/arqx/status`, { timeout: 15000 });
                res.json({ success: true, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch ARQX bridge status';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_pdcx_status',
        exceptionHandler(async (_req, res) => {
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(`${tradeBase}/bridge/pdcx/status`, { timeout: 15000 });
                res.json({ success: true, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch PDCx bridge status';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_arqx_history',
        exceptionHandler(async (req, res) => {
            const limitRaw = Number(req.query.limit);
            const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 50;
            const typeRaw = String(req.query.type || 'all').trim().toLowerCase();
            const type = typeRaw === 'mint' || typeRaw === 'burn' || typeRaw === 'all' ? typeRaw : null;
            if (!type) {
                res.status(400).json({ success: false, error: 'type must be mint, burn, or all' });
                return;
            }
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(`${tradeBase}/bridge/arqx/history`, {
                    params: { limit, type },
                    timeout: 15000,
                    validateStatus: () => true,
                });
                if (response.status >= 400) {
                    const message = response.data?.error
                        || response.data?.message
                        || `Trade API returned ${response.status}`;
                    res.status(response.status === 429 ? 429 : 502).json({
                        success: false,
                        error: message,
                    });
                    return;
                }
                res.json({ success: true, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch ARQX bridge history';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_pdcx_history',
        exceptionHandler(async (req, res) => {
            const limitRaw = Number(req.query.limit);
            const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 50;
            const typeRaw = String(req.query.type || 'all').trim().toLowerCase();
            const type = typeRaw === 'mint' || typeRaw === 'burn' || typeRaw === 'all' ? typeRaw : null;
            if (!type) {
                res.status(400).json({ success: false, error: 'type must be mint, burn, or all' });
                return;
            }
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(`${tradeBase}/bridge/pdcx/history`, {
                    params: { limit, type },
                    timeout: 15000,
                    validateStatus: () => true,
                });
                if (response.status >= 400) {
                    const message = response.data?.error
                        || response.data?.message
                        || `Trade API returned ${response.status}`;
                    res.status(response.status === 429 ? 429 : 502).json({
                        success: false,
                        error: message,
                    });
                    return;
                }
                res.json({ success: true, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch PDCx bridge history';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/pdc_market',
        exceptionHandler(async (_req, res) => {
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const [tickerResponse, usdResponse] = await Promise.all([
                    axios.get(`${tradeBase}/ticker`, { timeout: 15000 }),
                    axios.get(`${tradeBase}/prices/usd`, { timeout: 15000 }).catch(() => null),
                ]);
                const tickers = Array.isArray(tickerResponse.data?.tickers) ? tickerResponse.data.tickers : [];
                const usdBook = (usdResponse?.data?.prices && typeof usdResponse.data.prices === 'object')
                    ? usdResponse.data.prices as Record<string, number>
                    : {};

                const pdcBtcx = tickers.find((t: any) =>
                    t?.symbol === 'PDC-BTCX'
                    || (t?.base === 'PDC' && t?.quote === 'BTCX')
                );
                const arqxBtcx = tickers.find((t: any) =>
                    t?.symbol === 'ARQX-BTCX'
                    || (t?.base === 'ARQX' && t?.quote === 'BTCX')
                );

                const usd = Number(pdcBtcx?.lastUsd);
                const btcx = Number(pdcBtcx?.last);
                if (!Number.isFinite(usd) || usd <= 0 || !Number.isFinite(btcx) || btcx <= 0) {
                    res.status(502).json({ success: false, error: 'PDC market price not available' });
                    return;
                }
                const btcxUsdFromBook = Number(usdBook.BTCX);
                const btcxUsd = (Number.isFinite(btcxUsdFromBook) && btcxUsdFromBook > 0)
                    ? btcxUsdFromBook
                    : usd / btcx;

                const arqxLastUsd = Number(arqxBtcx?.lastUsd);
                const arqxLast = Number(arqxBtcx?.last);
                const arqxBid = Number(arqxBtcx?.bid);
                const arqxAsk = Number(arqxBtcx?.ask);
                const arqxMid = (Number.isFinite(arqxBid) && arqxBid > 0 && Number.isFinite(arqxAsk) && arqxAsk > 0)
                    ? (arqxBid + arqxAsk) / 2
                    : (Number.isFinite(arqxBid) && arqxBid > 0
                        ? arqxBid
                        : (Number.isFinite(arqxAsk) && arqxAsk > 0 ? arqxAsk : NaN));
                const arqxInBtcx = Number.isFinite(arqxLast) && arqxLast > 0
                    ? arqxLast
                    : arqxMid;
                const arqxUsdFromBook = Number(usdBook.ARQX);
                let arqxUsd = Number.isFinite(arqxLastUsd) && arqxLastUsd > 0
                    ? arqxLastUsd
                    : (Number.isFinite(arqxInBtcx) && arqxInBtcx > 0 && btcxUsd > 0
                        ? arqxInBtcx * btcxUsd
                        : NaN);
                if (!(Number.isFinite(arqxUsd) && arqxUsd > 0)
                    && Number.isFinite(arqxUsdFromBook) && arqxUsdFromBook > 0) {
                    arqxUsd = arqxUsdFromBook;
                }

                res.json({
                    success: true,
                    data: {
                        symbol: pdcBtcx.symbol || 'PDC-BTCX',
                        usd,
                        btcx,
                        pdcUsd: usd,
                        btcxUsd,
                        arqxUsd: Number.isFinite(arqxUsd) && arqxUsd > 0 ? arqxUsd : null,
                        arqxBtcx: Number.isFinite(arqxInBtcx) && arqxInBtcx > 0 ? arqxInBtcx : null,
                        source: 'trade',
                        timestamp: pdcBtcx.timestamp ?? arqxBtcx?.timestamp ?? null,
                    },
                });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch Trade ticker';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_deposit_by_txid',
        exceptionHandler(async (req, res) => {
            const txid = String(req.query.txid || '').trim();
            if (!/^[0-9a-fA-F]{64}$/.test(txid)) {
                res.status(400).json({
                    success: false,
                    found: false,
                    error: 'txid must be 64 hex characters',
                });
                return;
            }
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(
                    `${tradeBase}/bridge/deposit/by-txid/${encodeURIComponent(txid)}`,
                    { timeout: 15000, validateStatus: () => true }
                );
                if (response.status === 404) {
                    res.status(404).json({
                        success: true,
                        found: false,
                        data: response.data || { found: false },
                    });
                    return;
                }
                if (response.status >= 400) {
                    const message = response.data?.error
                        || response.data?.message
                        || `Trade API returned ${response.status}`;
                    res.status(response.status === 429 ? 429 : 502).json({
                        success: false,
                        found: false,
                        error: message,
                    });
                    return;
                }
                res.json({ success: true, found: response.data?.found !== false, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to look up bridge deposit';
                res.status(502).json({ success: false, found: false, error: message });
            }
        })
    );

    app.get(
        '/api/bridge_history',
        exceptionHandler(async (req, res) => {
            const limitRaw = Number(req.query.limit);
            const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.trunc(limitRaw))) : 50;
            const typeRaw = String(req.query.type || 'all').trim().toLowerCase();
            const type = typeRaw === 'mint' || typeRaw === 'burn' || typeRaw === 'all' ? typeRaw : null;
            if (!type) {
                res.status(400).json({ success: false, error: 'type must be mint, burn, or all' });
                return;
            }
            const tradeBase = (config.trade_api_url || 'https://api.trade.privacydatacoin.com/api').replace(/\/$/, '');
            try {
                const response = await axios.get(`${tradeBase}/bridge/history`, {
                    params: { limit, type },
                    timeout: 15000,
                    validateStatus: () => true,
                });
                if (response.status >= 400) {
                    const message = response.data?.error
                        || response.data?.message
                        || `Trade API returned ${response.status}`;
                    res.status(response.status === 429 ? 429 : 502).json({
                        success: false,
                        error: message,
                    });
                    return;
                }
                res.json({ success: true, data: response.data });
            } catch (error: any) {
                const message = error?.response?.data?.message
                    || error?.message
                    || 'Failed to fetch bridge history';
                res.status(502).json({ success: false, error: message });
            }
        })
    );

    app.get(
        '/api/get_blocks_details/:start/:count',
        exceptionHandler(async (req, res) => {
            try {
                const start = parseInt(req.params.start, 10);
                let count = parseInt(req.params.count, 10);

                if (!Number.isFinite(start) || start < 0 || !Number.isFinite(count) || count <= 0) {
                    res.status(400).json({ error: 'Invalid parameters' });
                    return;
                }
                if (count > config.maxDaemonRequestCount) {
                    count = config.maxDaemonRequestCount;
                }
                const result = await getBlocksDetails({ start, count });
                res.json(result);
            } catch (error) {
                console.log(error);

                res.status(500).json({ error: error.message });
            }
        })
    );

    const sendLastBlocks = exceptionHandler(async (req, res) => {
        try {
            const rawCount = req.params.count ?? req.query.count;
            const count = lastBlocksCount(rawCount, config.maxDaemonRequestCount);
            const result = await getLastBlocks(count);
            res.json(result);
        } catch (error: any) {
            console.log(error);
            res.status(500).json({ error: error.message });
        }
    });

    app.get('/api/get_last_blocks', sendLastBlocks);
    app.get('/api/get_last_blocks/:count', sendLastBlocks);

    app.get('/api/get_asset_details/:asset_id', exceptionHandler(async (req, res) => {
        const { asset_id } = req.params;

        // Check if the asset exists in the database using Sequelize
        const dbAsset = await Asset.findOne({ where: { asset_id } });

        if (!dbAsset) {
            try {
                // Fetch the assets whitelist from the external API
                const allAssets = [];
                if (config.assets_whitelist_url) {
                    const response = await axios.get(config.assets_whitelist_url);
                    if (!response.data.assets) {
                        throw new Error('Assets whitelist response not correct');
                    }
                    allAssets.push(...response.data.assets);
                }

                allAssets.unshift(nativeCoinAsset());

                // Find the asset in the whitelist
                const whitelistedAsset = allAssets.find(e => e.asset_id === asset_id);

                if (whitelistedAsset) {
                    return res.json({ success: true, asset: whitelistedAsset });
                } else {
                    return res.json({ success: false, data: "Asset not found" });
                }
            } catch (error) {
                return res.status(500).json({ success: false, error: error.message });
            }
        } else {
            // If asset is found in the database, return it
            return res.json({ success: true, asset: dbAsset });
        }
    }));


    app.get(
        '/api/get_visibility_info',
        exceptionHandler(async (_, res) => {
            const result = await getVisibilityInfo();
            res.send(result)
        })
    );

    app.get(
        '/api/get_tx_pool_details/:count',
        exceptionHandler(async (req, res, next) => {
            let count = parseInt(req.params.count, 10);

            if (!Number.isFinite(count) || count < 0) {
                res.status(400).json({ error: 'Invalid parameters' });
                return;
            }
            res.json(await getTxPoolDetails(count))
        })
    );

    app.get(
        '/api/get_alt_blocks_details/:offset/:count',
        exceptionHandler(async (req, res, next) => {
            let offset = parseInt(req.params.offset, 10);
            let count = parseInt(req.params.count, 10);

            if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(count) || count <= 0) {
                res.status(400).json({ error: 'Invalid parameters' });
                return;
            }
            if (count > config.maxDaemonRequestCount) {
                count = config.maxDaemonRequestCount;
            }
            const result = await AltBlock.findAll({
                order: [['height', 'DESC']],
                limit: count,
                offset: offset
            });

            res.json(result.map(e => e.toJSON()));
        })
    );

    app.get(
        '/api/get_alt_block_details/:id',
        exceptionHandler(async (req, res, next) => {
            const id = req.params.id.toLowerCase();

            if (id) {
                const altBlock = await AltBlock.findOne({
                    where: {
                        hash: id
                    }
                });

                if (altBlock) {
                    res.json(altBlock.toJSON());
                } else {
                    res.json([]);
                }
            } else {
                res.status(500).json({
                    message: `/get_out_info/:amount/:i ${req.params}`
                });
            }
        })
    );

    app.get(
        '/api/get_all_pool_tx_list',
        exceptionHandler(async (req, res) => {
            const response = await axios({
                method: 'get',
                url: config.api,
                data: {
                    method: 'get_all_pool_tx_list'
                }
            })
            res.json(response.data)
        })
    )

    app.get(
        '/api/get_pool_txs_details',
        exceptionHandler(async (req, res) => {
            const response = await axios({
                method: 'get',
                url: config.api,
                data: {
                    method: 'get_pool_txs_details'
                }
            })
            res.json(response.data)
        })
    )

    app.get(
        '/api/get_pool_txs_brief_details',
        exceptionHandler(async (req, res) => {
            const response = await axios({
                method: 'get',
                url: config.api,
                data: {
                    method: 'get_pool_txs_brief_details'
                }
            })
            res.json(response.data)
        })
    )

    app.get('/api/price', exceptionHandler(async (req, res) => {


        function calcFiatPrice(pricePerAssetUSD: number | undefined, ratesPerUSD: {
            [key: string]: number | undefined;
        }) {
            const fiatPrices: { [key: string]: number } = {};

            const entries = Object.entries(ratesPerUSD);

            for (const entry of entries) {
                const [fiatName, pricePerUsd] = entry;

                fiatPrices[fiatName] = ((pricePerAssetUSD || 0) * (pricePerUsd || 0));

            }

            const entitiesToExclude = [
                "lastUpdated",
                "btc",
                "eth",
                "ltc",
                "bch",
                "bnb",
                "eos",
                "xrp",
                "xlm",
                "link",
                "dot",
                "yfi",
            ]

            for (const entity of entitiesToExclude) {
                delete fiatPrices[entity];
            }

            return fiatPrices;
        }

        interface ResponsePriceData {
            name: string;
            pdc_price?: number;
            usd: number | undefined;
            usd_24h_change: number | undefined;
            fiat_prices: {
                [key: string]: number;
            };
        }

        interface ResponseData {
            success: boolean;
            data: {
                [key: string]: ResponsePriceData;
            };
        }

        if (req.query.asset_id) {
            if (req.query.asset_id === PDC_ASSET_ID) {
                if (!state.priceData?.pdc?.price) {
                    return res.send({ success: false, data: 'Price not found' });
                }

                return res.send({
                    success: true,
                    data: {
                        name: 'PDC',
                        usd: state.priceData?.pdc?.price,
                        pdc_price: 1,
                        usd_24h_change: state.priceData?.pdc?.usd_24h_change,
                        fiat_prices: calcFiatPrice(state.priceData?.pdc?.price, state?.fiat_rates),
                    }
                });
            }


            const assetData = await Asset.findOne({
                where: { asset_id: req.query.asset_id }
            });

            if (!assetData) {
                return res.json({ success: false, data: "Asset not found" });
            }


            if (!config.trade_api_url) {
                return res.json({ success: false, data: "Trade API is not configured" });
            }

            const assetsPricesResponse = await axios({
                method: 'post',
                url: config.trade_api_url + '/dex/get-assets-price-rates',
                data: { assetsIds: [assetData.asset_id] },
            });


            const usdPrice = ((assetsPricesResponse?.data?.priceRates?.[0]?.rate || 0) * (state.priceData?.pdc?.price || 0))

            return res.json({
                success: true,
                data: {
                    name: assetData.full_name,
                    usd: usdPrice,
                    pdc_price: (usdPrice / (state.priceData?.pdc?.price || 1)),
                    usd_24h_change: null,
                    fiat_prices: calcFiatPrice(usdPrice, state?.fiat_rates),
                }
            });


            // Assuming that you handle further processing of the `assetData` here...
        }


        const responseData: ResponseData = {
            success: true,
            data: {
                pdc: {
                    name: "PDC",
                    usd: state.priceData?.pdc?.price,
                    pdc_price: 1,
                    usd_24h_change: state.priceData?.pdc?.usd_24h_change,
                    fiat_prices: calcFiatPrice(state.priceData?.pdc?.price, state?.fiat_rates),
                }
            }
        };

        switch (String(req.query.asset || '').toLowerCase()) {
            case "ethereum":
                if (state.priceData?.ethereum?.price === undefined) {
                    responseData.data = {};
                    responseData.success = false;
                } else {
                    responseData.data = {
                        ethereum: {
                            usd: state.priceData?.ethereum?.price,
                            pdc_price: state.priceData?.ethereum?.price / (state.priceData?.pdc?.price || 1),
                            usd_24h_change: state.priceData?.ethereum?.usd_24h_change,
                            name: "Ethereum",
                            fiat_prices: calcFiatPrice(state.priceData?.ethereum?.price, state?.fiat_rates),
                        }
                    };
                }
                break;
            case "pdcx":
                // Wrapped PDCX tracks native PDC USD (same feed as ?asset=pdc).
                if (state.priceData?.pdc?.price === undefined) {
                    responseData.data = {};
                    responseData.success = false;
                } else {
                    responseData.data = {
                        pdcx: {
                            name: "Wrapped PDCX",
                            usd: state.priceData?.pdc?.price,
                            pdc_price: 1,
                            usd_24h_change: state.priceData?.pdc?.usd_24h_change,
                            fiat_prices: calcFiatPrice(state.priceData?.pdc?.price, state?.fiat_rates),
                        }
                    };
                }
                break;
            default:
                if (state.priceData?.pdc?.price === undefined) {
                    responseData.data = {};
                    responseData.success = false;
                }
                break;
        }

        return res.json(responseData);
    }));

    app.post('/api/get_assets_price_rates', exceptionHandler(async (req, res) => {
        const { assetsIds } = req.body;
        if (!assetsIds) {
            return res.json({ success: false, data: "Asset id not provided" });
        }
        if (!config.trade_api_url) {
            return res.json({ success: false, data: "Trade API is not configured" });
        }
        try {
            const assetsPricesResponse = await axios({
                method: 'post',
                url: config.trade_api_url + '/dex/get-assets-price-rates',
                data: { assetsIds },
                timeout: 15000,
                validateStatus: () => true,
            });

            const assetsPrices = assetsPricesResponse.data;
            if (assetsPricesResponse.status < 400 && assetsPrices?.success) {
                return res.json({ success: true, priceRates: assetsPrices.priceRates });
            }
            return res.json({ success: false, data: "Assets not found" });
        } catch (error) {
            console.log('get_assets_price_rates failed', error);
            return res.json({ success: false, data: "Assets price rates unavailable" });
        }
    }))

    app.get('/api/explorer_status', exceptionHandler(async (req, res) => {

        res.json({
            success: true,
            data: {
                explorer_status: state.explorer_status,
                daemon_version: state.explorer_status === "offline" ? null : (state.daemon_version ?? null),
            }
        });
    }));

    app.get('/api/get_matrix_addresses', exceptionHandler(async (req, res) => {
        const { page, items } = req.query;

        if (!page || !items) {
            return res.status(200).send({
                success: false,
                data: "no page or items provided"
            })
        }

        if (!config.matrix_api_url) {
            return res.status(200).send({
                success: false,
                data: "Matrix API is not configured"
            })
        }

        const matrixAddressesResponse = await fetch(`${config.matrix_api_url}/get-registered-addresses/?page=${encodeURIComponent(String(page))}&items=${encodeURIComponent(String(items))}`)
            .then(res => res.json())

        const { addresses } = matrixAddressesResponse;

        if (matrixAddressesResponse?.success && addresses) {
            return res.status(200).send({
                success: true,
                addresses
            })
        } else {
            return res.status(200).send({
                success: false,
            })
        }
    }))



    io.on('connection', (socket) => {
        console.log('new socket connected');

        const onSocketInfo = () => emitSocketInfo(socket);
        const onSocketPool = async () => {
            io.emit('get_transaction_pool_info', JSON.stringify(await getTxPoolDetails(0)));
        };

        socket.on('get-socket-info', onSocketInfo);
        socket.on('get-socket-pool', onSocketPool);

        socket.on('disconnect', () => {
            console.log('Socket disconnected');
            socket.off('get-socket-info', onSocketInfo);
            socket.off('get-socket-pool', onSocketPool);
        });
    })

    app.all('*', (req, res) => {
        return handle(req, res);
    });
    // config.server_port
    server.listen(config.server_port, () => {
        // @ts-ignore
        log(`Server listening on port ${server?.address()?.port}`)
    })




    // App logic




    const syncTransactions = async () => {
        if (state.block_array.length > 0) {
            let blockInserts: IBlock[] = [];
            let transactionInserts: ITransaction[] = [];
            let chartInserts: IChart[] = [];
            let outInfoInserts: IOutInfo[] = [];

            for (const bl of state.block_array) {
                try {
                    if (bl.tr_count === undefined) bl.tr_count = bl.transactions_details.length;
                    if (bl.tr_out === undefined) bl.tr_out = [];

                    let localTr: any;

                    while (!!(localTr = bl.transactions_details.splice(0, 1)[0])) {
                        let response = await get_tx_details(localTr.id);

                        let tx_info = response.data.result.tx_info;

                        // for (let item of tx_info.extra) {
                        //     if (item.type === 'alias_info') {
                        //         let arr = item.short_view.split('-->');
                        //         let aliasName = arr[0];
                        //         let aliasAddress = arr[1];
                        //         let aliasComment = parseComment(item.datails_view || item.details_view);
                        //         let aliasTrackingKey = parseTrackingKey(item.datails_view || item.details_view);
                        //         let aliasBlock = bl.height;
                        //         let aliasTransaction = localTr.id;

                        //         await Alias.update(
                        //             { enabled: 0 },
                        //             { where: { alias: aliasName } }
                        //         );

                        //         try {
                        //             await Alias.upsert({
                        //                 alias: decodeString(aliasName),
                        //                 address: aliasAddress,
                        //                 comment: decodeString(aliasComment),
                        //                 tracking_key: decodeString(aliasTrackingKey),
                        //                 block: aliasBlock,
                        //                 transact: aliasTransaction,
                        //                 enabled: 1,
                        //             });
                        //         } catch (error) {
                        //             log(`SyncTransactions() Insert into aliases ERROR: ${error}`);
                        //         }
                        //     }
                        // }

                        for (let item of tx_info.ins) {
                            if (item.global_indexes) {
                                bl.tr_out.push({
                                    amount: item.amount,
                                    i: item.global_indexes[0],
                                });
                            }
                        }

                        transactionInserts.push({
                            keeper_block: tx_info.keeper_block,
                            tx_id: tx_info.id,
                            amount: tx_info.amount.toString(),
                            blob_size: tx_info.blob_size,
                            extra: decodeString(JSON.stringify(tx_info.extra)),
                            fee: tx_info.fee,
                            ins: decodeString(JSON.stringify(tx_info.ins)),
                            outs: decodeString(JSON.stringify(tx_info.outs)),
                            pub_key: tx_info.pub_key,
                            timestamp: tx_info.timestamp,
                            attachments: decodeString(
                                JSON.stringify(!!tx_info.attachments ? tx_info.attachments : {})
                            ),
                        });
                    }
                } catch (error) {
                    log(`SyncTransactions() Inserting aliases ERROR: ${error}`);
                }

                chartInserts.push({
                    height: bl.height,
                    actual_timestamp: bl.actual_timestamp,
                    block_cumulative_size: bl.block_cumulative_size,
                    cumulative_diff_precise: bl.cumulative_diff_precise,
                    difficulty: bl.difficulty,
                    tr_count: bl.tr_count ? bl.tr_count : 0,
                    type: bl.type,
                });

                if (bl.tr_out && bl.tr_out.length > 0) {
                    for (let localOut of bl.tr_out) {
                        let localOutAmount = new BigNumber(localOut.amount).toNumber();
                        let response = await get_out_info(localOutAmount, localOut.i);

                        outInfoInserts.push({
                            amount: localOut.amount?.toString(),
                            i: localOut.i,
                            tx_id: response.data.result.tx_id,
                            block: bl.height,
                        });
                    }

                    await sequelize.transaction(async (transaction) => {
                        try {
                            if (outInfoInserts.length > 0) {
                                await OutInfo.bulkCreate(outInfoInserts, {
                                    ignoreDuplicates: true,
                                    transaction,
                                });
                            }
                        } catch (error) {
                            log(`SyncTransactions() Insert Into out_info ERROR: ${error}`);
                        }
                    });
                }

                blockInserts.push({
                    height: bl.height,
                    actual_timestamp: bl.actual_timestamp,
                    base_reward: bl.base_reward,
                    blob: bl.blob,
                    block_cumulative_size: bl.block_cumulative_size,
                    block_tself_size: bl.block_tself_size,
                    cumulative_diff_adjusted: bl.cumulative_diff_adjusted,
                    cumulative_diff_precise: bl.cumulative_diff_precise,
                    difficulty: bl.difficulty,
                    effective_fee_median: bl.effective_fee_median,
                    tx_id: bl.id,
                    is_orphan: bl.is_orphan,
                    penalty: bl.penalty,
                    prev_id: bl.prev_id,
                    summary_reward: bl.summary_reward,
                    this_block_fee_median: bl.this_block_fee_median,
                    timestamp: bl.timestamp,
                    total_fee: bl.total_fee,
                    total_txs_size: bl.total_txs_size,
                    tr_count: bl.tr_count ? bl.tr_count : 0,
                    type: bl.type,
                    miner_text_info: decodeString(bl.miner_text_info),
                    already_generated_coins: bl.already_generated_coins,
                    object_in_json: decodeString(bl.object_in_json),
                    pow_seed: bl.pow_seed,
                });
            }

            await sequelize.transaction(async (transaction) => {
                try {

                    if (blockInserts.length > 0) {
                        await Block.bulkCreate(blockInserts, {
                            transaction,
                            ignoreDuplicates: true
                        });
                    }

                    if (transactionInserts.length > 0) {
                        await Transaction.bulkCreate(transactionInserts, {
                            ignoreDuplicates: true,
                            transaction,
                        });
                    }

                    if (chartInserts.length > 0) {
                        await Chart.bulkCreate(chartInserts, {
                            transaction,
                            ignoreDuplicates: true
                        });
                    }

                    // const elementOne = state.block_array[0];
                    const newLastBlock = state.block_array.pop();
                    setLastBlock({
                        height: newLastBlock.height,
                        tx_id: newLastBlock.id,
                    });
                    log(`BLOCKS: db = ${lastBlock.height}/ server = ${blockInfo.height}`);

                    // await sequelize.query(
                    //     `CALL update_statistics(${Math.min(elementOne.height, lastBlock.height)})`,
                    //     { transaction }
                    // );

                    setState({
                        ...state,
                        block_array: [],
                    })
                } catch (error) {
                    console.log(error);

                    log(`SyncTransactions() Transaction Commit ERROR: ${error}`);
                    throw error;
                }
            });
        }
    };


    const syncBlocks = async () => {

        console.log('Sync block called');

        try {

            // await syncPrevBlocksTnxKeepers(lastBlock.height);

            let count = (blockInfo?.height || 0) - lastBlock.height + 1;
            if (count > 100) {
                setState({
                    ...state,
                    explorer_status: 'syncing'
                });
                count = 100;
            }
            if (count < 0) {
                count = 1;
            }

            // Get block details from the external service
            let response = await get_blocks_details(lastBlock.height + 1, count);
            let localBlocks = response.data.result && response.data.result.blocks ? response.data.result.blocks : [];

            if (localBlocks.length && lastBlock.tx_id === localBlocks[0].prev_id) {
                state.block_array = localBlocks;
                await syncTransactions();

                if (lastBlock.height >= (blockInfo?.height || 0) - 1) {
                    state.now_blocks_sync = false;
                    // config.websocket.enabled_during_sync = true;
                    await emitSocketInfo();
                } else {
                    await pause(state.serverTimeout);
                    await syncBlocks();
                }
            } else {
                const deleteHeightThreshold = lastBlock.height - 100;

                // Delete blocks with height greater than the threshold
                await Block.destroy({
                    where: {
                        height: {
                            [Op.gt]: deleteHeightThreshold,
                        },
                    },
                });

                // Find the block with the maximum height after deletion
                const result = await Block.findOne({
                    order: [['height', 'DESC']],
                });

                if (result) {
                    setLastBlock(result.dataValues);
                } else {
                    setLastBlock({
                        height: -1,
                        tx_id: '0000000000000000000000000000000000000000000000000000000000000000'
                    });
                }

                await pause(state.serverTimeout);
                await syncBlocks();
            }
        } catch (error) {
            log(`SyncBlocks() get_blocks_details ERROR: ${error.message}`);
            state.now_blocks_sync = false;
        }
    };

    const syncPrevBlocksTnxKeepers = async (syncedHeight: number) => {

        async function syncTnxKeepers(blocks: any[]) {
            for (const block of blocks) {

                const txs = block.transactions_details;

                for (const tx of txs) {
                    let response = await get_tx_details(tx.id);
                    const tx_info = response.data.result.tx_info;

                    await Transaction.update({
                        keeper_block: tx_info.keeper_block,
                    }, {
                        where: {
                            tx_id: tx_info.id
                        }
                    });
                }
            }
        }

        const count = 10;
        let response = await get_blocks_details(syncedHeight - count, count);


        let localBlocks = response.data?.result?.blocks || [];

        if (localBlocks.length) {
            await syncTnxKeepers(localBlocks);
        }
    }



    const syncAltBlocks = async () => {
        try {
            setState({
                ...state,
                statusSyncAltBlocks: true
            })

            // Start a transaction
            const transaction = await sequelize.transaction();

            try {
                // Delete all records from the alt_blocks table within the transaction
                await AltBlock.destroy({ where: {}, transaction });

                // Fetch the alt block details from the external service
                let response = await get_alt_blocks_details(0, state.countAltBlocksServer);

                // Iterate through the blocks and insert them into the alt_blocks table
                for (let block of response.data.result.blocks) {
                    await AltBlock.create({
                        height: block.height,
                        timestamp: block.timestamp,
                        actual_timestamp: block.actual_timestamp,
                        size: block.block_cumulative_size,
                        hash: block.id,
                        type: block.type,
                        difficulty: block.difficulty,
                        cumulative_diff_adjusted: block.cumulative_diff_adjusted,
                        cumulative_diff_precise: block.cumulative_diff_precise,
                        is_orphan: block.is_orphan,
                        base_reward: block.base_reward,
                        total_fee: block.total_fee,
                        penalty: block.penalty,
                        summary_reward: block.summary_reward,
                        block_cumulative_size: block.block_cumulative_size,
                        this_block_fee_median: block.this_block_fee_median,
                        effective_fee_median: block.effective_fee_median,
                        total_txs_size: block.total_txs_size,
                        transactions_details: JSON.stringify(block.transactions_details),
                        miner_txt_info: block.miner_text_info
                            .replace('\u0000', '')
                            .replace("'", "''"),
                        pow_seed: '', // Adjust as needed
                    }, { transaction });
                }

                // Commit the transaction
                await transaction.commit();

                // Get the updated count of alt blocks in the database
                setState({
                    ...state,
                    countAltBlocksDB: await AltBlock.count()
                })
            } catch (error) {
                // Rollback the transaction in case of an error
                await transaction.rollback();
                throw error;
            }
        } catch (error) {
            log(`SyncAltBlocks() ERROR: ${error.message}`);
        } finally {
            setState({
                ...state,
                statusSyncAltBlocks: false
            })
        }
    };

    const syncPool = async () => {
        try {
            // statusSyncPool = true;
            // countTrPoolServer = blockInfo.tx_pool_size;

            setState({
                ...state,
                statusSyncPool: true,
                countTrPoolServer: blockInfo.tx_pool_size
            });

            if (state.countTrPoolServer === 0) {
                // Clear the pool if there are no transactions on the server
                await Pool.destroy({ where: {} });
                setState({
                    ...state,
                    statusSyncPool: false
                })
                io.emit('get_transaction_pool_info', JSON.stringify([]));
            } else {
                let response = await get_all_pool_tx_list();

                if (response.data.result.ids) {
                    setState({
                        ...state,
                        pools_array: response?.data?.result?.ids || []
                    })

                    try {
                        // Delete pool entries not in the current pool list from the server
                        await Pool.destroy({
                            where: {
                                tx_id: {
                                    [Op.notIn]: state.pools_array
                                }
                            }
                        });
                    } catch (error) {
                        log(`Delete From Pool ERROR: ${error.message}`);
                    }

                    try {
                        // Fetch tx_id values already stored (bugfix: was attributes:['id'] → all undefined → re-insert)
                        const existingTransactions = await Pool.findAll({
                            attributes: ['tx_id']
                        });

                        const existingIds = new Set(
                            existingTransactions.map(tx => tx.tx_id).filter(Boolean)
                        );
                        const new_ids = state.pools_array.filter(id => !existingIds.has(id));

                        if (new_ids.length) {
                            try {
                                // Fetch details of the new transactions
                                let response = await get_pool_txs_details(new_ids);
                                if (response.data.result && response.data.result.txs) {

                                    const seen = new Set(existingIds);
                                    const txInserts = [];
                                    for (const tx of response.data.result.txs) {
                                        const txId = tx.id;
                                        if (!txId || seen.has(txId)) continue;
                                        seen.add(txId);
                                        txInserts.push({
                                            blob_size: tx.blob_size,
                                            fee: tx.fee,
                                            tx_id: txId,
                                            timestamp: tx.timestamp * 1e3,
                                        });
                                    }

                                    // Insert the new transactions into the pool
                                    if (txInserts.length > 0) {
                                        await sequelize.transaction(async (transaction) => {
                                            await Pool.bulkCreate(txInserts, { transaction, ignoreDuplicates: true });
                                        });
                                    }
                                }
                                io.emit('get_transaction_pool_info', JSON.stringify(await getTxPoolDetails(0)));
                            } catch (error) {
                                log(`Error fetching new pool transactions: ${error.message}`);
                            }
                        }

                        setState({
                            ...state,
                            statusSyncPool: false
                        });
                    } catch (error) {
                        log(`Select id from pool ERROR: ${error.message}`);
                    }
                } else {
                    setState({
                        ...state,
                        statusSyncPool: false
                    });
                }
            }
        } catch (error) {
            log(`SyncPool() ERROR: ${error.message}`);
            await Pool.destroy({ where: {} });

            setState({
                ...state,
                statusSyncPool: false
            });
        }
    };


    const getInfoTimer = async () => {
        console.log('Called git info timer');

        // chech explorer status

        const infoResponse = await get_info().then(r => r.data).catch(_ => null);
        const daemonVersion = readDaemonVersion(infoResponse);

        if (!infoResponse || !infoResponse?.result?.height) {
            setState({
                ...state,
                explorer_status: "offline",
                daemon_version: undefined,
            })
        } else {
            setState({
                ...state,
                explorer_status: "online",
                daemon_version: daemonVersion,
            });
        }

        if (!state.now_delete_offers) {
            try {
                const response = await get_info();

                const databaseHeight = await Block.max('height') || 0;

                console.log('databaseHeight', databaseHeight);
                console.log('blockchain height', response.data?.result?.height);



                setBlockInfo({
                    ...response.data.result,
                    database_height: databaseHeight
                });

                const burnedRow = await Transaction.findOne({
                    attributes: [[
                        literal(`COALESCE(SUM(CASE WHEN "fee" ~ '^[0-9]+$' THEN "fee"::numeric ELSE 0 END), 0)::text`),
                        "burned",
                    ]],
                    where: {
                        keeper_block: { [Op.gt]: 100 },
                    },
                    raw: true,
                }) as unknown as { burned: string } | null;

                const pdcBurned = burnedPdcFromAtomic(burnedRow?.burned ?? "0");

                console.log('PDC BURNED: ', burnedRow?.burned ?? "0");

                const refreshedVersion = readDaemonVersion(response.data);

                setState({
                    ...state,
                    countAliasesServer: response.data.result.alias_count,
                    countAltBlocksServer: response.data.result.alt_blocks_count,
                    countTrPoolServer: response.data.result.tx_pool_size,
                    pdcBurned,
                    daemon_version: state.explorer_status === "offline" ? undefined : (refreshedVersion ?? state.daemon_version),
                });

                if (!state.statusSyncPool) {
                    // Fetch the count of transactions in the pool using Sequelize
                    const poolTransactionCount = await Pool.count();

                    if (poolTransactionCount !== state.countTrPoolServer) {
                        log(
                            `need to update pool transactions, db=${poolTransactionCount} server=${state.countTrPoolServer}`
                        );
                        await syncPool();
                    }
                }

                if (!state.statusSyncAltBlocks) {
                    if (state.countAltBlocksServer !== state.countAltBlocksDB) {
                        log(
                            `need to update alt-blocks, db=${state.countAltBlocksDB} server=${state.countAltBlocksServer}`
                        );
                        await syncAltBlocks();
                    }
                }

                if (lastBlock.height !== (blockInfo.height || 0) - 1 && !state.now_blocks_sync) {
                    log(
                        `need to update blocks, db=${lastBlock.height} server=${blockInfo.height}`
                    );

                    // Fetch the count of aliases using Sequelize
                    const aliasCountDB = await Alias.count({
                        where: { enabled: true }
                    });

                    if (aliasCountDB !== state.countAliasesServer) {
                        log(
                            `need to update aliases, db=${aliasCountDB} server=${state.countAliasesServer}`
                        );
                    }

                    setState({
                        ...state,
                        now_blocks_sync: true
                    })
                    await syncBlocks();
                    await emitSocketInfo();
                }

                // With ZMQ PUB, HTTP polling is a slower safety reconcile.
                const reconcileMs = config.zmq_pub_endpoint
                    ? config.zmq_reconcile_ms
                    : 10_000;
                await pause(reconcileMs);
                return getInfoTimer();

            } catch (error) {
                log(`getInfoTimer() ERROR: ${error.message}`);
                blockInfo.daemon_network_state = 0;
                // Pause for 5 minutes on error
                await pause(300000);
                return getInfoTimer();
            }
        } else {
            // If now_delete_offers is true, pause for 10 seconds before retrying
            await pause(10000);
            return getInfoTimer();
        }
    };

    const pause = (ms: number) => {
        return new Promise((resolve) => setTimeout(resolve, ms));
    };

    /**
     * Fast path: bump tip from PUB payload and push Socket.io immediately,
     * then HTTP get_info + block/pool index in the background.
     */
    const reconcileFromZmqChain = async (payload: string) => {
        try {
            const hint = parseChainMainHint(payload);
            if (hint) {
                const databaseHeight = Number(await Block.max("height")) || 0;
                setBlockInfo({
                    ...blockInfo,
                    height: hint.tipHeight,
                    database_height: databaseHeight,
                    daemon_network_state: blockInfo.daemon_network_state ?? 2,
                });
                setState({
                    ...state,
                    explorer_status: "online",
                });
                log(`[zmq] optimistic tip=${hint.tipHeight} hash=${hint.tipHash.slice(0, 12)}…`);
                await emitSocketInfo();
            }

            const response = await get_info();
            const result = response.data?.result;
            if (!result?.height) return;

            const databaseHeight = Number(await Block.max("height")) || 0;
            setBlockInfo({
                ...result,
                database_height: databaseHeight,
            });
            setState({
                ...state,
                countAliasesServer: result.alias_count,
                countAltBlocksServer: result.alt_blocks_count,
                countTrPoolServer: result.tx_pool_size,
                explorer_status: "online",
                daemon_version: readDaemonVersion(response.data) ?? state.daemon_version,
            });

            const tip = Number(result.height) || 0;
            if (lastBlock.height !== tip - 1 && !state.now_blocks_sync) {
                log(`[zmq] chain wake: sync blocks db=${lastBlock.height} tip=${tip}`);
                setState({
                    ...state,
                    now_blocks_sync: true,
                });
                await syncBlocks();
            }
            if (!state.statusSyncPool) {
                await syncPool();
            }
            await emitSocketInfo();
        } catch (error) {
            log(`[zmq] chain wake ERROR: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    /**
     * Fast path: upsert mempool rows from PUB (id/size/fee) and emit UI update
     * without waiting for get_all_pool_tx_list. Full pool reconcile stays on
     * chain wake / HTTP timer (needed for removals).
     */
    const reconcileFromZmqTxPool = async (payload: string) => {
        try {
            const hints = parseTxPoolAddHints(payload);
            if (!hints.length) return;

            const now = Date.now();
            const rows = hints.map((hint) => ({
                tx_id: hint.id,
                blob_size: hint.blob_size,
                fee: hint.fee,
                timestamp: now,
            }));
            await sequelize.transaction(async (transaction) => {
                await Pool.bulkCreate(rows, { transaction, ignoreDuplicates: true });
            });
            const poolCount = await Pool.count();
            setState({
                ...state,
                countTrPoolServer: Math.max(state.countTrPoolServer || 0, poolCount),
            });
            log(`[zmq] optimistic pool +${rows.length} (db=${poolCount})`);
            io.emit("get_transaction_pool_info", JSON.stringify(await getTxPoolDetails(0)));
        } catch (error) {
            log(`[zmq] txpool wake ERROR: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    const start = async () => {
        try {
            // Delete all records from the alt_blocks table
            await AltBlock.destroy({
                where: {},
                truncate: true
            });

            // Get the block with the maximum height
            const lastBlockResult = await Block.findOne({
                order: [['height', 'DESC']],
            });

            if (lastBlockResult) {
                setLastBlock({
                    height: lastBlockResult.height,
                    tx_id: lastBlockResult.tx_id
                });
            }

            // Get the count of aliases
            const aliasCountResult = await Alias.count({
                where: { enabled: true }
            });
            setState({
                ...state,
                countAliasesDB: aliasCountResult
            });

            // Get the count of alt_blocks
            const altBlockCountResult = await AltBlock.count();
            setState({
                ...state,
                countAltBlocksDB: altBlockCountResult
            })

            if (config.zmq_pub_endpoint) {
                await startZmqDaemonSubscriber(
                    config.zmq_pub_endpoint,
                    {
                        onChain: reconcileFromZmqChain,
                        onTxPool: reconcileFromZmqTxPool,
                    },
                    { debounceMs: 50 }
                );
                log(`[zmq] enabled (optimistic tip/pool); HTTP reconcile every ${config.zmq_reconcile_ms}ms`);
            } else {
                log("[zmq] disabled; HTTP poll every 10s");
            }

            // Call the getInfoTimer function
            getInfoTimer();
        } catch (error) {
            log(`Start ERROR: ${error.message}`);
        }
    };

    start();
})();

cron.schedule("0 */4 * * *", async () => {
    console.log("[CRON] Syncing latest PDC price...");
    await syncLatestPrice();
}, { timezone: "UTC" });


(async () => {

    await waitForDb();


    await syncService.startSyncDaemon();

    if (process.env.RESYNC_ASSETS === "true") {
        console.log('Resyncing assets');

        await Asset.destroy({ where: {} });
    }

    /** Spot USD from Trade/oracle book only — never MEXC. */
    async function fetchOracleSpot(ticker: string): Promise<PriceData | null> {
        try {
            const url = oraclePricesUsdUrl(config.trade_api_url);
            const response = await axios.get(url, { timeout: 15000 });
            const book = (response.data?.prices && typeof response.data.prices === "object")
                ? response.data.prices as Record<string, unknown>
                : null;
            const price = readOracleBookPrice(book, ticker);
            if (price === undefined) return null;
            return {
                price,
                lastUpdated: new Date().toISOString(),
            };
        } catch (error) {
            console.error(`Error fetching ${ticker} price from oracle:`, error);
            return null;
        }
    }

    async function fetchPdcPrice() {
        return fetchOracleSpot("PDC");
    }

    async function fetchEthereumPrice() {
        return fetchOracleSpot("ETH");
    }

    // Fetch fiat rates from CoinGecko
    async function fetchFiatRates() {
        try {
            const { data: supportedCurrencies } = await axios({
                method: 'get',
                url: `https://api.coingecko.com/api/v3/simple/supported_vs_currencies`,
            });

            // Validate the response is an array
            if (!Array.isArray(supportedCurrencies)) {
                console.error(
                    'CoinGecko supported currencies response is not an array:',
                    supportedCurrencies,
                );
                return null;
            }

            const { data: ratesData } = await axios({
                method: 'get',
                url: `https://api.coingecko.com/api/v3/simple/price?ids=usd&vs_currencies=${supportedCurrencies.join(
                    ',',
                )}`,
            });

            if (ratesData?.usd) {
                return {
                    ...ratesData.usd,
                    usd: 1, // USD to USD is always 1
                    lastUpdated: new Date().toISOString(),
                };
            }
            return null;
        } catch (error) {
            console.error('Error fetching fiat rates from CoinGecko:', error);
            return null;
        }
    }

    while (true) {
        try {
            // Fetch assets from external API
            async function fetchAssets(offset, count) {
                try {
                    const response = await axios({
                        method: 'get',
                        url: config.api,
                        data: {
                            method: 'get_assets_list',
                            params: {
                                count: count,
                                offset: offset,
                            }
                        }
                    });

                    return response?.data?.result?.assets || [];
                } catch {
                    return [];
                }
            }


            const pdcPrice = await fetchPdcPrice();
            const ethPrice = await fetchEthereumPrice();
            const pricesToIncert = {
                pdc: pdcPrice || null,
                ethereum: ethPrice || null,
            };

            const validPrices = Object.entries(pricesToIncert)
                .map(e => {
                    if (!e[1]) {
                        return null;
                    }
                    return {
                        [e[0]]: e[1]
                    };
                })
                .filter(e => e !== null);

            const validPricesObject = Object.assign({}, ...validPrices);

            setState({
                ...state,
                priceData: {
                    ...state.priceData,
                    ...validPricesObject
                },
            });



            // Fetch fiat rates every 1h (3600 seconds)
            if (
                Date.now() -
                (state?.fiat_rates?.lastUpdated
                    ? new Date(state.fiat_rates.lastUpdated).getTime()
                    : 0) >
                3600 * 1000
            ) {
                const fiatRates = await fetchFiatRates();

                if (fiatRates) {
                    setState({
                        ...state,
                        fiat_rates: fiatRates,
                    });
                }
            }


            // Fetch all assets
            const assets: IAsset[] = [];
            let iterator = 0;
            const amountPerIteration = 100;

            while (true) {
                const newAssets = (await fetchAssets(iterator, amountPerIteration))
                    .filter(e => /^[A-Za-z0-9]{1,14}$/.test(e.ticker) && /^[A-Za-z0-9.,:!?\-() ]{0,400}$/.test(e?.full_name));
                if (!newAssets.length) break;
                assets.push(...newAssets);
                iterator += amountPerIteration;
            }

            console.log('Got assets list', assets.length);

            // Fetch existing assets from the database
            const assetsRows = await Asset.findAll();

            // Update or delete existing assets
            for (const assetRow of assetsRows) {
                const foundAsset = assets.find(e => e.asset_id === assetRow.asset_id);
                if (!foundAsset) {
                    // Delete asset if not found in the external data
                    await Asset.destroy({
                        where: { asset_id: assetRow.asset_id }
                    });
                } else {
                    // Update existing asset
                    const {
                        asset_id,
                        logo,
                        price_url,
                        ticker,
                        full_name,
                        total_max_supply,
                        current_supply,
                        decimal_point,
                        meta_info,
                        price
                    } = foundAsset;

                    await Asset.update({
                        logo: logo || "",
                        price_url: price_url || "",
                        ticker: ticker || "",
                        full_name: full_name || "",
                        total_max_supply: total_max_supply?.toString() || "0",
                        current_supply: current_supply?.toString() || "0",
                        decimal_point: decimal_point || 0,
                        meta_info: meta_info || "",
                        price: price
                    }, {
                        where: { asset_id }
                    });
                }
            }

            const addedAssetsIds = new Set<string>();

            // Insert new assets
            for (const asset of assets) {
                const foundAsset = assetsRows.find(e => e.asset_id === asset.asset_id);

                if (!foundAsset && !addedAssetsIds.has(asset.asset_id) && asset.asset_id) {
                    const {
                        asset_id,
                        logo,
                        price_url,
                        ticker,
                        full_name,
                        total_max_supply,
                        current_supply,
                        decimal_point,
                        meta_info,
                        price = 0
                    } = asset;

                    await Asset.create({
                        asset_id,
                        logo: logo || "",
                        price_url: price_url || "",
                        ticker,
                        full_name,
                        total_max_supply: total_max_supply?.toString(),
                        current_supply: current_supply?.toString(),
                        decimal_point,
                        meta_info: meta_info || "",
                        price
                    });

                    addedAssetsIds.add(asset_id);
                }
            }
        } catch (error) {
            console.log('ASSETS PARSING ERROR');
            console.log('Error: ', error);
        }

        // Wait for 60 seconds before the next iteration
        await new Promise(res => setTimeout(res, 10 * 1e3));
    }
})();