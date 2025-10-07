import { ethers } from 'ethers';
import { IUniswapV2Router, IUniswapV2Factory, IUniswapV2Pair } from './abi.js';
import { getReservesEth } from './filters.js';

const SEL = { addLiquidityETH: '0xf305d719', addLiquidity: '0xe8e33700' };

export function watchMempoolAddLP({ provider, routerList, factory, weth, minLpEth, maxLpEth, onCandidate }){
  // ✅ FIX #1: Thêm fallback nếu không có WSS
  if (!(provider instanceof ethers.WebSocketProvider)) { 
    console.log('[mempool] ⚠️  No WebSocket provider - Using FALLBACK mode');
    console.log('[mempool] 🔄 Will check PairCreated events from blocks instead');
    
    // Fallback: Listen to PairCreated on new blocks
    const fIface = new ethers.Interface(IUniswapV2Factory);
    const pairCreatedTopic = fIface.getEvent('PairCreated').topicHash;
    
    provider.on('block', async (blockNumber) => {
      try {
        const logs = await provider.getLogs({
          address: factory,
          topics: [pairCreatedTopic],
          fromBlock: blockNumber,
          toBlock: blockNumber
        });
        
        for (const log of logs) {
          const { args } = fIface.parseLog(log);
          const [t0, t1, pair] = [args[0], args[1], args[2]];
          const token = t0.toLowerCase() === weth.toLowerCase() ? t1.toLowerCase()
                      : t1.toLowerCase() === weth.toLowerCase() ? t0.toLowerCase() : null;
          
          if (!token) continue;
          
          // Check reserves
          const { ethReserve } = await getReservesEth({ provider, pair, weth });
          const ethNow = Number(ethers.formatEther(ethReserve));
          
          if (ethNow >= minLpEth && ethNow <= maxLpEth) {
            console.log(`[mempool] ✅ Found pair in block ${blockNumber}: ${token}`);
            onCandidate({ token, pair, eth: ethNow });
          }
        }
      } catch (e) {
        console.error(`[mempool] Error processing block ${blockNumber}:`, e.message);
      }
    });
    
    return { stop: () => { try { provider.off('block'); } catch {} } };
  }

  // ════════════════════════════════════════════
  // ORIGINAL WSS LOGIC (với improvements)
  // ════════════════════════════════════════════
  
  const routers = new Set(routerList.map(a=>a.toLowerCase()));
  const rIface = new ethers.Interface(IUniswapV2Router);
  const fIface = new ethers.Interface(IUniswapV2Factory);
  const pIface = new ethers.Interface(IUniswapV2Pair);
  const pairCreated = fIface.getEvent('PairCreated').topicHash;
  const mintTopic = pIface.getEvent('Mint').topicHash;

  const pending = new Map(); // token -> meta
  const processed = new Set(); // Avoid duplicates

  // ✅ FIX: Thêm check meta tồn tại
  const onPending = async (hash) => {
    try{
      const tx = await provider.getTransaction(hash);
      if (!tx || !tx.to) return;
      const to = tx.to.toLowerCase();
      if (!routers.has(to)) return;
      const sel = (tx.data||'0x').slice(0,10);
      if (sel !== SEL.addLiquidityETH && sel !== SEL.addLiquidity) return;

      let token = null, ethFloat = 0;
      if (sel === SEL.addLiquidityETH){
        const parsed = rIface.parseTransaction({ data: tx.data });
        token = parsed.args[0];
        ethFloat = Number(ethers.formatEther(tx.value||0n));
      } else {
        const parsed = rIface.parseTransaction({ data: tx.data });
        const [a,b, aDesired, bDesired] = [parsed.args[0], parsed.args[1], parsed.args[2], parsed.args[3]];
        if (a.toLowerCase()===weth.toLowerCase()) ethFloat = Number(ethers.formatEther(aDesired));
        if (b.toLowerCase()===weth.toLowerCase()) ethFloat = Number(ethers.formatEther(bDesired));
        token = a.toLowerCase()===weth.toLowerCase()? b : (b.toLowerCase()===weth.toLowerCase()? a : null);
      }
      if (!token) return;
      if (ethFloat < minLpEth || ethFloat > maxLpEth) return;
      
      const tokenLower = token.toLowerCase();
      if (processed.has(tokenLower)) return; // Skip if already processed
      
      pending.set(tokenLower, { eth: ethFloat, timestamp: Date.now() });
      console.log(`[mempool] 👀 Detected AddLP pending: ${tokenLower.slice(0,10)}... LP≈${ethFloat}ETH`);
      
      // Cleanup old pending after 5 minutes
      setTimeout(() => {
        if (pending.has(tokenLower) && !processed.has(tokenLower)) {
          pending.delete(tokenLower);
          console.log(`[mempool] ⏰ Timeout cleaning: ${tokenLower.slice(0,10)}...`);
        }
      }, 300000);
    }catch(e){
      console.error('[mempool] Error in onPending:', e.message);
    }
  };

  provider.on('pending', onPending);
  console.log('[mempool] 👂 Listening to pending transactions...');

  const pairFilter = { address: factory, topics: [pairCreated] };
  provider.on(pairFilter, async (log) => {
    try{
      const { args } = fIface.parseLog(log);
      const [t0, t1, pair] = [args[0], args[1], args[2]];
      const token = t0.toLowerCase()===weth.toLowerCase()? t1.toLowerCase()
                  : t1.toLowerCase()===weth.toLowerCase()? t0.toLowerCase() : null;
      if (!token) return;
      
      const tokenLower = token.toLowerCase();
      
      // ✅ FIX: Check nếu đã process rồi thì skip
      if (processed.has(tokenLower)) {
        console.log(`[mempool] ⏭️  Already processed: ${tokenLower.slice(0,10)}...`);
        return;
      }
      
      console.log(`[mempool] 🎯 PairCreated detected: ${tokenLower.slice(0,10)}... pair=${pair.slice(0,10)}...`);
      
      const meta = pending.get(tokenLower);
      
      // ✅ FIX: Nếu không có meta từ pending → vẫn xử lý (có thể miss mempool)
      if (!meta) {
        console.log(`[mempool] ⚠️  No pending meta, checking reserves directly...`);
        // Direct check reserves
        try {
          const { ethReserve } = await getReservesEth({ provider, pair, weth });
          const ethNow = Number(ethers.formatEther(ethReserve));
          
          if (ethNow >= minLpEth && ethNow <= maxLpEth) {
            processed.add(tokenLower);
            console.log(`[mempool] ✅ Direct match: ${tokenLower.slice(0,10)}... LP=${ethNow}ETH`);
            onCandidate({ token: tokenLower, pair, eth: ethNow });
          } else {
            console.log(`[mempool] ⏭️  Out of range: ${ethNow}ETH (need ${minLpEth}-${maxLpEth})`);
          }
        } catch (e) {
          console.error(`[mempool] Error reading reserves:`, e.message);
        }
        return;
      }
      
      // Original flow với meta
      const mintFilter = { address: pair, topics: [mintTopic] };
      const once = async () => {
        try {
          provider.off(mintFilter, once);
          
          const { ethReserve } = await getReservesEth({ provider, pair, weth });
          const ethNow = Number(ethers.formatEther(ethReserve));
          
          console.log(`[mempool] 📊 Mint confirmed: ${tokenLower.slice(0,10)}... LP=${ethNow}ETH`);
          
          if (ethNow >= minLpEth && ethNow <= maxLpEth){
            processed.add(tokenLower);
            console.log(`[mempool] ✅ CANDIDATE: ${tokenLower}`);
            onCandidate({ token: tokenLower, pair, eth: ethNow });
          } else {
            console.log(`[mempool] ⏭️  Out of range: ${ethNow}ETH`);
          }
          
          pending.delete(tokenLower);
        } catch (e) {
          console.error(`[mempool] Error in Mint handler:`, e.message);
        }
      };
      
      provider.on(mintFilter, once);
      
      // Timeout for Mint event
      setTimeout(() => {
        try {
          provider.off(mintFilter, once);
          if (!processed.has(tokenLower)) {
            console.log(`[mempool] ⏰ Mint timeout: ${tokenLower.slice(0,10)}...`);
          }
        } catch {}
      }, 60000); // 1 minute timeout
      
    }catch(e){
      console.error('[mempool] Error in PairCreated handler:', e.message);
    }
  });

  console.log('[mempool] 👂 Listening to PairCreated events...');

  return { 
    stop: ()=>{ 
      try{ 
        provider.off('pending', onPending); 
        provider.off(pairFilter);
        console.log('[mempool] 🛑 Stopped listening');
      }catch{} 
    } 
  };
}