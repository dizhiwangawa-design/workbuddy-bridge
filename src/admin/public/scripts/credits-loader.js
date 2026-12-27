/**
 * 积分轮询器：不直接依赖 DOM、core.js 或全局定时器。
 *
 * app.js 注入请求函数、暂停判定、回调与定时器，方便在 Node 里直接验证
 * 30 秒固定刷新、重叠保护、手动强制刷新与过期响应丢弃。
 */
export const CREDITS_REFRESH_MS=30000;

function messageOf(error){
  return String(error&&error.message?error.message:error||'积分查询失败').slice(0,160);
}

function createCreditsLoader(options){
  var opts=options||{};
  var request=opts.request;
  if(typeof request!=='function') throw new Error('credits loader requires request(path)');
  var isPaused=opts.isPaused||function(){return false};
  var onUpdate=opts.onUpdate||function(){};
  var intervalMs=Math.max(1,Number(opts.intervalMs)||CREDITS_REFRESH_MS);
  var setIntervalImpl=opts.setInterval||setInterval;
  var clearIntervalImpl=opts.clearInterval||clearInterval;
  var now=opts.now||Date.now;

  var snapshot=null;
  var error=null;
  var loading=false;
  var started=false;
  var timer=null;
  var epoch=0;
  var active=null;
  var queued=null;
  var queueSequence=0;

  function notify(){
    onUpdate(snapshot,{error:error,loading:loading,started:started});
  }

  function failureSnapshot(errorValue){
    // 刷新失败时旧余额已经不能代表当前值：覆盖为明确的失败账号态，
    // 而不是继续显示旧数字或把失败伪装成 0。上一次查询时间仍保留作诊断，
    // 自动停用开关也只回显服务端实际状态。
    return {
      ok:false,
      updatedAt:snapshot&&snapshot.updatedAt?snapshot.updatedAt:now(),
      total:null,
      complete:false,
      accounts:[],
      failedAccounts:[],
      autoDisableOnZero:snapshot?!!snapshot.autoDisableOnZero:false,
      ttlMs:snapshot&&snapshot.ttlMs?snapshot.ttlMs:intervalMs,
      message:messageOf(errorValue),
    };
  }

  function launch(force){
    if(!started&&!force) return Promise.resolve(snapshot);
    var requestEpoch=epoch;
    var token={task:null};
    active=token;
    loading=true;
    notify();

    token.task=Promise.resolve().then(function(){
      return request(force?'/api/credits?refresh=1':'/api/credits');
    }).then(function(value){
      if(requestEpoch!==epoch||active!==token) return snapshot;
      snapshot=value;
      error=null;
      return snapshot;
    },function(errorValue){
      if(requestEpoch!==epoch||active!==token) return snapshot;
      snapshot=failureSnapshot(errorValue);
      error=messageOf(errorValue);
      return snapshot;
    }).then(function(value){
      if(requestEpoch!==epoch||active!==token) return value;
      active=null;
      loading=false;
      var next=queued;
      queued=null;
      if(next&&next.visible&&(started||next.sequence>0)){
        var forced=launch(true);
        forced.then(function(result){
          next.waiters.forEach(function(resolve){resolve(result)});
        });
      }else{
        notify();
      }
      return value;
    });
    return token.task;
  }

  function run(force){
    if(active){
      if(!force) return active.task;
      if(!queued) queued={waiters:[],visible:true,sequence:queueSequence};
      return new Promise(function(resolve){queued.waiters.push(resolve)});
    }
    if(force) queueSequence+=1;
    return launch(!!force);
  }

  function start(){
    if(started) return;
    started=true;
    // epoch 只增不减：stop/start 不能与旧请求共用代际号，否则迟到响应会回写。
    epoch+=1;
    void run(false);
    timer=setIntervalImpl(function(){
      if(!started||isPaused()) return;
      // 轮询必须显式穿透服务端的 30 秒 TTL；否则缓存相位可能把一次
      // 取数推迟到下一个周期，页面实际上变成约 60 秒才看到新值。
      // 上一次请求未结束时仍由 run() 复用或排队，不得叠加请求。
      void run(true);
    },intervalMs);
  }

  function stop(){
    started=false;
    if(queued) queued.visible=false;
    if(timer!==null){
      clearIntervalImpl(timer);
      timer=null;
    }
    active=null;
    loading=false;
    if(queued){
      var cancelled=queued;
      queued=null;
      cancelled.waiters.forEach(function(resolve){resolve(snapshot)});
    }
  }

  function refresh(){
    return run(true);
  }

  return {
    get snapshot(){return snapshot},
    get error(){return error},
    get loading(){return loading},
    get started(){return started},
    start:start,
    stop:stop,
    refresh:refresh,
    get intervalMs(){return intervalMs},
  };
}

export { createCreditsLoader };
