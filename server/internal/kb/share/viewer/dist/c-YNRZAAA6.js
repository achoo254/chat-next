function l(t,n,e,i){let a=n<=0?0:i(t.slice(0,n)),c=e>=t.length?i(t):i(t.slice(0,e));return{x:a,width:Math.max(0,c-a)}}function u(t,n){return n>0?`${t/n*100}%`:"0%"}export{l as a,u as b};
