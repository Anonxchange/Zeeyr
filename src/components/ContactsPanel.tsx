import { useMemo, useState } from 'react';
import { Phone, MessageSquare, Plus, Trash2, Search, AlertCircle } from 'lucide-react';
import type { Contact } from '../types';

interface ContactsPanelProps {
  contacts: Contact[];
  onCreateContact: (data: { name: string; phone: string; company: string; notes: string }) => Promise<void>;
  onDeleteContact: (id: string) => Promise<void>;
  onCallContact: (phone: string, name: string) => void;
  onSmsContact: (phone: string, name: string) => void;
}

export function ContactsPanel({
  contacts,
  onCreateContact,
  onDeleteContact,
  onCallContact,
  onSmsContact,
}: ContactsPanelProps) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [company, setCompany] = useState('');
  const [notes, setNotes] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        c.company.toLowerCase().includes(q),
    );
  }, [contacts, searchQuery]);

  const handleAdd = async () => {
    setErrorMsg('');
    if (!name.trim() || !phone.trim()) {
      setErrorMsg('Name and phone number are required.');
      return;
    }
    if (!/^\+?[0-9\-\s()]{4,32}$/.test(phone.trim())) {
      setErrorMsg('Enter a valid phone number (digits, +, spaces, or dashes).');
      return;
    }
    setSaving(true);
    try {
      await onCreateContact({
        name: name.trim(),
        phone: phone.trim(),
        company: company.trim(),
        notes: notes.trim(),
      });
      setName('');
      setPhone('');
      setCompany('');
      setNotes('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save contact.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Add Contact</h2>
          <p className="text-sm text-slate-500">Shared customer directory accessible to all active workspace staff.</p>
        </div>

        {errorMsg && (
          <div className="flex items-center gap-2 text-sm text-red-700">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Full name"
            className="h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
          />
          <input
            type="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+15552345678"
            className="h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
          />
          <input
            type="text"
            value={company}
            onChange={(e) => setCompany(e.target.value)}
            placeholder="Company (optional)"
            className="h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
          />
          <div className="flex gap-2">
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Notes"
              className="flex-1 h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
            <button
              type="button"
              onClick={handleAdd}
              disabled={saving}
              className="h-10 px-4 inline-flex items-center gap-1.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              Save
            </button>
          </div>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 sm:px-6 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h3 className="text-base font-semibold text-slate-900">
            Contacts ({filtered.length})
          </h3>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search contacts..."
              className="h-9 pl-8 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No contacts yet. Add your first client above for one-click calling and SMS.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 bg-slate-50/70">
                  <th className="py-2.5 px-4 sm:px-6">Name</th>
                  <th className="py-2.5 px-4">Phone</th>
                  <th className="py-2.5 px-4">Company</th>
                  <th className="py-2.5 px-4">Notes</th>
                  <th className="py-2.5 px-4 sm:px-6 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2.5 px-4 sm:px-6 font-medium text-slate-900 whitespace-nowrap">
                      {c.name}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {c.phone}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">{c.company || '—'}</td>
                    <td className="py-2.5 px-4 text-slate-500 max-w-xs truncate">{c.notes || '—'}</td>
                    <td className="py-2.5 px-4 sm:px-6 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onCallContact(c.phone, c.name)}
                          className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-md whitespace-nowrap"
                        >
                          <Phone className="w-3 h-3" />
                          Call
                        </button>
                        <button
                          type="button"
                          onClick={() => onSmsContact(c.phone, c.name)}
                          className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap"
                        >
                          <MessageSquare className="w-3 h-3" />
                          SMS
                        </button>
                        <button
                          type="button"
                          onClick={() => onDeleteContact(c.id)}
                          className="p-1.5 text-slate-400 hover:text-red-600 rounded-md"
                          title="Delete contact"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
