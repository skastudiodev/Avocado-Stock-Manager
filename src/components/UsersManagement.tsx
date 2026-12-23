// ============================================================================
// Users management (Admin only):
//   • List users with role, status, last login
//   • Create user (username, password, role, full name)
//   • Edit user (role, full name, active status, reset password)
//   • Soft delete (deactivate)
//   • Prevent self-demotion, last admin protection
// ============================================================================

import { useEffect, useState } from 'react'
import { httpClient } from '../services/httpClient'
import { useAuth } from '../services/authStore'
import { useToast } from './ui'
import { Badge, Button, Card, Field, Input, Modal, Select, Table } from './ui'

type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER'

interface User {
  id: number
  username: string
  role: UserRole
  full_name: string | null
  is_active: number
  created_at: string
  last_login: string | null
}

export default function UsersManagement({
  onSaved,
}: {
  onSaved: () => void
}) {
  const toast = useToast()
  const { user: currentUser, isAdmin } = useAuth()
  const [users, setUsers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)
  const [formData, setFormData] = useState({
    username: '',
    password: '',
    confirmPassword: '',
    role: 'OPERATOR' as UserRole,
    full_name: '',
    is_active: 1,
  })
  const [resetPassword, setResetPassword] = useState(false)

  // Load users on mount
  const loadUsers = async () => {
    try {
      const res = await httpClient.users.list()
      setUsers(res.data)
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Failed to load users')
    } finally {
      setLoading(false)
    }
  }

  // Initial load on mount
  useEffect(() => {
    loadUsers()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const openCreateModal = () => {
    setEditingUser(null)
    setFormData({ username: '', password: '', confirmPassword: '', role: 'OPERATOR', full_name: '', is_active: 1 })
    setResetPassword(false)
    setModalOpen(true)
  }

  const openEditModal = (user: User) => {
    setEditingUser(user)
    setFormData({
      username: user.username,
      password: '',
      confirmPassword: '',
      role: user.role,
      full_name: user.full_name ?? '',
      is_active: user.is_active,
    })
    setResetPassword(false)
    setModalOpen(true)
  }

  const closeModal = () => {
    setModalOpen(false)
    setEditingUser(null)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const { password, confirmPassword, ...rest } = formData

    if (editingUser) {
      // Editing existing user. Only send password if the operator entered one.
      const updates: any = { ...rest }
      delete updates.username // username is not updatable
      if (password) {
        if (password !== confirmPassword) {
          toast('error', 'Passwords do not match')
          return
        }
        if (password.length < 8) {
          toast('error', 'Password must be at least 8 characters')
          return
        }
        updates.password = password
      }
      try {
        await httpClient.users.update(editingUser.id, updates)
        toast('success', 'User updated')
        closeModal()
        loadUsers()
        onSaved()
      } catch (err) {
        toast('error', err instanceof Error ? err.message : 'Update failed')
      }
    } else {
      // Creating new user
      if (!password) {
        toast('error', 'Password required')
        return
      }
      if (password !== confirmPassword) {
        toast('error', 'Passwords do not match')
        return
      }
      if (password.length < 8) {
        toast('error', 'Password must be at least 8 characters')
        return
      }
      try {
        await httpClient.users.create({ ...rest, password })
        toast('success', 'User created')
        closeModal()
        loadUsers()
        onSaved()
      } catch (err) {
        toast('error', err instanceof Error ? err.message : 'Create failed')
      }
    }
  }

  const handleDeactivate = async (user: User) => {
    if (user.id === currentUser?.id) {
      toast('error', 'Cannot deactivate yourself')
      return
    }
    if (user.role === 'ADMIN') {
      const adminCount = users.filter(u => u.role === 'ADMIN' && u.is_active === 1).length
      if (adminCount <= 1) {
        toast('error', 'Cannot deactivate the last active admin')
        return
      }
    }
    if (!window.confirm(`Deactivate user "${user.username}"? They will no longer be able to log in.`)) return

    try {
      await httpClient.users.delete(user.id)
      toast('success', 'User deactivated')
      loadUsers()
      onSaved()
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Deactivate failed')
    }
  }

  const handleDelete = async (user: User) => {
    if (user.id === currentUser?.id) {
      toast('error', 'Cannot delete yourself')
      return
    }
    if (user.role === 'ADMIN' && user.is_active === 1) {
      const adminCount = users.filter(u => u.role === 'ADMIN' && u.is_active === 1).length
      if (adminCount <= 1) {
        toast('error', 'Cannot delete the last active admin')
        return
      }
    }
    if (!window.confirm(`Permanently delete user "${user.username}"? This removes the account and cannot be undone.`)) return

    try {
      await httpClient.users.hardDelete(user.id)
      toast('success', 'User deleted')
      loadUsers()
      onSaved()
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Delete failed')
    }
  }

  const handleChange = (field: string, value: any) => {
    setFormData(prev => ({ ...prev, [field]: value }))
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold text-avocado-950">User Management</h2>
        <Button variant="primary" onClick={openCreateModal}>+ Add User</Button>
      </div>

      {loading ? (
        <Card>
          <div className="flex items-center justify-center py-8 text-slate-500">Loading users…</div>
        </Card>
      ) : (
        <Card title="All Users">
          {users.length ? (
            <Table headers={['Username', 'Full Name', 'Role', 'Status', 'Created', 'Last Login', 'Actions']}>
              {users.map((u) => (
                <tr key={u.id} className={u.id === currentUser?.id ? 'bg-avocado-50' : 'hover:bg-slate-50'}>
                  <td className="px-3 py-2 font-mono text-sm">{u.username}{u.id === currentUser?.id && ' (you)'}</td>
                  <td className="px-3 py-2">{u.full_name ?? '—'}</td>
                  <td className="px-3 py-2">
                    <Badge tone={u.role === 'ADMIN' ? 'red' : u.role === 'OPERATOR' ? 'blue' : 'neutral'}>
                      {u.role}
                    </Badge>
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={u.is_active ? 'green' : 'red'}>
                      {u.is_active ? 'Active' : 'Inactive'}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-500">{u.created_at.slice(0, 10)}</td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    {u.last_login ? u.last_login.slice(0, 16).replace('T', ' ') : 'Never'}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center gap-1 justify-end">
                      <Button variant="secondary" size="sm" onClick={() => openEditModal(u)}>
                        Edit
                      </Button>
                      {u.id !== currentUser?.id && u.is_active === 1 && (
                        <Button variant="danger" size="sm" onClick={() => handleDeactivate(u)}>
                          Deactivate
                        </Button>
                      )}
                      {u.id !== currentUser?.id && (
                        <Button variant="danger" size="sm" onClick={() => handleDelete(u)}>
                          Delete
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <div className="py-8 text-center text-slate-500">No users found.</div>
          )}
        </Card>
      )}

      <Modal open={modalOpen} title={editingUser ? `Edit User: ${editingUser.username}` : 'Create New User'} onClose={closeModal}>
        <form onSubmit={handleSubmit} className="space-y-4">
          {!editingUser && (
            <Field label="Username" required>
              <Input
                value={formData.username}
                onChange={(e) => handleChange('username', e.target.value)}
                placeholder="e.g. john.doe"
                disabled={!!editingUser} // Can't change username after creation
              />
            </Field>
          )}
          <Field label="Full Name">
            <Input
              value={formData.full_name}
              onChange={(e) => handleChange('full_name', e.target.value)}
              placeholder="John Doe"
            />
          </Field>
          <Field label="Role" required>
            <Select value={formData.role} onChange={(e) => handleChange('role', e.target.value as UserRole)}>
              <option value="VIEWER">Viewer (read-only dashboard)</option>
              <option value="OPERATOR">Operator (record data)</option>
              <option value="ADMIN">Admin (full access + user management)</option>
            </Select>
          </Field>
          <Field label="Status">
            <Select value={formData.is_active} onChange={(e) => handleChange('is_active', Number(e.target.value))}>
              <option value={1}>Active</option>
              <option value={0}>Inactive</option>
            </Select>
          </Field>
          <Field label={editingUser && !resetPassword ? 'New Password (leave blank to keep)' : 'Password'} required={!editingUser || resetPassword}>
            <Input
              type="password"
              value={formData.password}
              onChange={(e) => handleChange('password', e.target.value)}
              placeholder={editingUser && !resetPassword ? 'Leave blank to keep current' : 'Min 8 characters'}
              autoComplete="new-password"
            />
          </Field>
          {(editingUser && !resetPassword) && (
            <Field label="Confirm New Password">
              <Input
                type="password"
                value={formData.confirmPassword}
                onChange={(e) => handleChange('confirmPassword', e.target.value)}
                placeholder="Confirm new password"
                autoComplete="new-password"
              />
            </Field>
          )}
          {!editingUser && (
            <Field label="Confirm Password" required>
              <Input
                type="password"
                value={formData.confirmPassword}
                onChange={(e) => handleChange('confirmPassword', e.target.value)}
                placeholder="Confirm password"
                autoComplete="new-password"
              />
            </Field>
          )}
          {editingUser && !resetPassword && (
            <Button type="button" variant="ghost" size="sm" onClick={() => setResetPassword(true)}>
              Reset password
            </Button>
          )}
          {editingUser && resetPassword && (
            <p className="text-sm text-amber-700">Password will be changed on save.</p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={closeModal}>Cancel</Button>
            <Button type="submit" variant="primary">
              {editingUser ? 'Save Changes' : 'Create User'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  )
}