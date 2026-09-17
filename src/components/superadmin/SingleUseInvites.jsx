import { useEffect, useState } from "react";
import { supabase } from "../../lib/supabase.js";
import { getAllCompanies } from "../../services/superadmin.service.js";
import { createInvite, getInvites } from "../../services/enterprise.service.js";

export function SingleUseInvites({ styles: S }) {
  const [companies, setCompanies] = useState([]), [company, setCompany] = useState("");
  const [branches, setBranches] = useState([]), [selected, setSelected] = useState([]);
  const [role, setRole] = useState("vm"), [days, setDays] = useState(7);
  const [invites, setInvites] = useState([]), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { getAllCompanies().then(setCompanies).catch(e => setError(e.message)); }, []);
  useEffect(() => {
    let alive = true;
    setBranches([]); setSelected([]); setInvites([]); setError("");
    if (company) Promise.all([
      supabase.from("branches").select("id,name").eq("company_id", company).eq("is_active", true), getInvites(company),
    ]).then(([result, rows]) => {
      if (!alive) return;
      if (result.error) throw result.error;
      setBranches(result.data || []); setInvites(rows);
    }).catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [company]);
  const issue = async () => {
    setBusy(true); setError("");
    try {
      if (!company || !Number.isFinite(Number(days)) || days < 1 || days > 30) throw new Error("Select a company and expiration between 1 and 30 days.");
      if (role !== "manager" && (selected.length === 0 || (role !== "area_manager" && selected.length !== 1))) throw new Error("Select the invite's branch scope.");
      const { data, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      await createInvite(company, role, { branchIds: role === "manager" ? null : selected, expiresAt: new Date(Date.now() + Number(days) * 86400000).toISOString() }, data.user.id);
      setInvites(await getInvites(company));
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  return <section style={{ marginBottom: 24 }}>
    <h2>Single-use invitations</h2>
    {error && <div role="alert" style={{ color: "#f87171" }}>{error}</div>}
    <label>Company<select style={S.sel} value={company} onChange={e => setCompany(e.target.value)} disabled={busy}>
      <option value="">Select company</option>{companies.filter(c => c.is_active).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select></label>
    <label>Role<select style={S.sel} value={role} disabled={busy} onChange={e => { setRole(e.target.value); setSelected([]); }}>
      <option value="vm">VM</option><option value="store_manager">Store Manager</option><option value="area_manager">Area Manager</option><option value="manager">Head VM</option>
    </select></label>
    {role !== "manager" && <fieldset style={{ border: "1px solid #ffffff22", marginBottom: 12 }}><legend>Permitted branches</legend>
      {branches.map(b => <label key={b.id} style={{ display: "block", padding: 6 }}><input type={role === "area_manager" ? "checkbox" : "radio"} name="invite-branch" disabled={busy} checked={selected.includes(b.id)} onChange={() => setSelected(role === "area_manager" ? selected.includes(b.id) ? selected.filter(id => id !== b.id) : [...selected, b.id] : [b.id])} /> {b.name}</label>)}
    </fieldset>}
    <label>Expires in days<input style={S.inp} type="number" min="1" max="30" value={days} disabled={busy} onChange={e => setDays(e.target.value)} /></label>
    <button style={S.btnP} disabled={busy || !company} onClick={issue}>{busy ? "Issuing..." : "Issue invite"}</button>
    <div style={{ overflowX: "auto", marginTop: 16 }}><table style={{ width: "100%", textAlign: "start" }}>
      <thead><tr><th>Code</th><th>Role</th><th>Expires</th><th>Status</th></tr></thead>
      <tbody>{invites.map(i => <tr key={i.id}><td style={{ overflowWrap: "anywhere" }}>{i.code}</td><td>{i.role}</td><td>{i.expires_at ? new Date(i.expires_at).toLocaleString() : "No expiration"}</td><td>{i.used_by || i.used_at ? "Used" : !i.expires_at || Date.parse(i.expires_at) <= Date.now() ? "Unavailable" : "Available"}</td></tr>)}</tbody>
    </table></div>
  </section>;
}
