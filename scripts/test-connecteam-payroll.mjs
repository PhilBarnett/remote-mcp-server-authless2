import test from 'node:test';
import assert from 'node:assert/strict';
import { readConnecteamPayroll } from '../src/tools/connecteam-payroll.ts';

const env = { CONNECTEAM_PAYROLL_API_KEY: 'fixture-secret-not-real', CONNECTEAM_PAYROLL_CLOCK_ID: '12345' };
const period = { action: 'period', start_date: '2027-01-01', end_date: '2027-01-14' };
const response = (data, paging) => Response.json({ requestId: 'fixture', data, ...(paging ? { paging } : {}) });
const point = (timestamp) => ({ timestamp, timezone: 'Australia/Sydney', source: { type:'mobile' }, locationData: { latitude: 99, address:'private-location' } });
const shift = { id:'shift-1', start:point(1798765200), end:point(1798794000), employeeNote:'private-employee-note', shiftAttachments:[{url:'private-file'}] };
const day = { date:'2027-01-01', dailyTotalHours:8, dailyTotalWorkHours:7.5, dailyTotalPaidBreakHours:.5, dailyTotalUnpaidBreakHours:.5, isApproved:false, isSubmitted:true, isLocked:false, payItems:[{hours:8,payRule:{id:'regular',type:'regular',code:'REG'},actualPayRate:999,totalPay:7992}],records:[{timeActivityId:'shift-1',start:shift.start,end:shift.end,basePayRate:999}] };
const employee = (userId) => ({userId, firstName:'Synthetic',lastName:String(userId),isArchived:false,email:'private-email@example.invalid',phoneNumber:'private-phone',customFields:[{name:'bank',value:'private-bank'}]});

function fixture(options = {}) {
  const calls = [];
  const fetcher = async (value, init) => {
    const url = new URL(value); calls.push({url, init});
    assert.equal(url.origin, 'https://api.connecteam.com'); assert.equal(init.method,'GET'); assert.equal(init.redirect,'manual');
    assert.equal(init.headers['X-API-KEY'],env.CONNECTEAM_PAYROLL_API_KEY); assert.ok(!init.body);
    if (options.fault === 'throw') throw Error('secret: '+env.CONNECTEAM_PAYROLL_API_KEY);
    if (options.fault === 'redirect') return new Response('private error text',{status:302,headers:{Location:'https://example.invalid/private-redirect'}});
    if (url.pathname === '/time-clock/v1/time-clocks') return response({timeClocks:[{id:options.wrongClock?99999:12345,name:'Fixture',isArchived:options.archived??false}]});
    if (url.pathname === '/users/v1/users') {
      assert.equal(url.searchParams.get('userStatus'),'all');
      const offset = Number(url.searchParams.get('offset'));
      const entries = options.pages ? (offset===0 ? Array.from({length:100},(_,i)=>employee(i+1)) : [employee(101)]) : [employee(1),employee(2),employee(3)];
      const total = options.pages?101:3;
      return response({users:entries},{total,offset:options.badPaging?0:offset+entries.length});
    }
    if (url.pathname.endsWith('/timesheet')) {
      assert.equal(url.searchParams.get('startDate'),period.start_date); assert.equal(url.searchParams.get('endDate'),period.end_date);
      assert.ok(!url.searchParams.has('isApproved'));
      return response({startDate:options.wrongPeriod?'2027-01-02':period.start_date,endDate:period.end_date,users:[{userId:1,dailyRecords:options.duplicateDays?[day,day]:[day]}]});
    }
    if (url.pathname.endsWith('/time-activities')) return response({timeActivitiesByUsers:[{userId:1,shifts:[shift],manualBreaks:[],timeOffs:[]},{userId:2,shifts:[{...shift,id:'open-shift',end:null}],manualBreaks:[],timeOffs:[]}]});
    throw Error('unexpected path');
  };
  return {calls,fetcher};
}

test('unconfigured, invalid actions and dates fail before network access', async () => {
 const f=fixture();
 assert.deepEqual(await readConnecteamPayroll({action:'status'},{},f.fetcher), {configured:false,connected:false,read_only:true,pending_shift_requests_verified:false});
 for (const bad of [{action:'modify'}, {action:'period',start_date:'2027-02-30',end_date:'2027-03-01'}, {...period,end_date:'2027-03-01'}, {...period,clock_id:12345}, {action:'status',start_date:'2027-01-01'}]) await assert.rejects(readConnecteamPayroll(bad,env,f.fetcher));
 await assert.rejects(readConnecteamPayroll(period,{},f.fetcher));
 assert.equal(f.calls.length,0);
});

test('status verifies fixed active clock and does not retrieve employee data', async () => {
 const f=fixture(); const r=await readConnecteamPayroll({action:'status'},env,f.fetcher); assert.equal(r.connected,true); assert.equal(r.clock_id,12345); assert.equal(f.calls.length,1);
 for (const opts of [{wrongClock:true},{archived:true}]) { const g=fixture(opts); await assert.rejects(readConnecteamPayroll(period,env,g.fetcher),/expected active/i); assert.equal(g.calls.length,1); }
});

test('complete period returns only allowlisted payroll data, flags open shifts and missing entries', async () => {
 const f=fixture(); const r=await readConnecteamPayroll(period,env,f.fetcher);
 assert.equal(r.timesheet_user_count,1); assert.equal(r.roster_count,3); assert.equal(r.activity_user_count,2); assert.equal(r.work_hours_decimal_sum,7.5); assert.equal(r.timesheet_record_count,1);
 assert.equal(r.users[0].daily_records[0].records[0].start.timestamp,shift.start.timestamp);
 assert.ok(r.users[0].warnings.includes('DAYS_NOT_CONFIRMED_APPROVED')); assert.ok(r.users[1].warnings.includes('OPEN_OR_INVALID_SHIFT')); assert.ok(r.users[1].warnings.includes('SHIFTS_WITHOUT_TIMESHEET'));
 assert.equal(r.users_not_returned_by_clock[0].user_id,3); assert.equal(r.pending_shift_requests_verified,false);
 for (const forbidden of ['private-email','private-phone','private-bank','private-location','private-employee-note','private-file','actualPayRate','basePayRate','totalPay','fixture-secret']) assert.ok(!JSON.stringify(r).includes(forbidden),forbidden);
 assert.equal(f.calls.length,4);
});

test('paginates full roster and rejects incomplete paging and wrong/duplicate dates', async () => {
 const f=fixture({pages:true}); const r=await readConnecteamPayroll(period,env,f.fetcher);
 assert.equal(r.roster_count,101); assert.equal(f.calls.filter(c=>c.url.pathname==='/users/v1/users').length,2);
 for (const opts of [{badPaging:true},{wrongPeriod:true},{duplicateDays:true}]) { const g=fixture(opts); await assert.rejects(readConnecteamPayroll(period,env,g.fetcher)); }
});

test('network and redirect failures are sanitized and no fallback is used', async () => {
 for (const fault of ['throw','redirect']) { const f=fixture({fault}); await assert.rejects(readConnecteamPayroll(period,env,f.fetcher),err=>!err.message.includes('fixture-secret')&&!err.message.includes('private error text')&&!err.message.includes('private-redirect')&&(fault !== 'redirect' || /no redirect was followed/.test(err.message))); assert.equal(f.calls.length,1); }
});
