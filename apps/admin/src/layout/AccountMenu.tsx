import { useState } from 'react';
import { DownOutlined, KeyOutlined, LogoutOutlined, UserOutlined } from '@ant-design/icons';
import { Avatar, Button, Dropdown } from 'antd';
import { ChangePassword } from '../auth/ChangePassword';
import { useAuth } from '../auth/store';
import { mayDiscard } from '../lib/unsaved';
import { AVATAR } from './theme';

/** The signed-in person in the top bar. Their menu opens under the pointer, and by a click, a tap or Enter. */
export function AccountMenu() {
  const name = useAuth((s) => s.me?.name);
  const logout = useAuth((s) => s.logout);
  const [open, setOpen] = useState(false);
  const [changing, setChanging] = useState(false);

  return (
    <>
      <Dropdown
        open={open}
        // Hovering opens with a delay, which can end after an entry was clicked: not over the password form.
        onOpenChange={(next) => setOpen(next && !changing)}
        placement="bottomRight"
        menu={{
          items: [
            { key: 'password', icon: <KeyOutlined />, label: 'Change password' },
            { type: 'divider' },
            { key: 'logout', icon: <LogoutOutlined />, label: 'Sign out', danger: true },
          ],
          onClick: ({ key }) => {
            setOpen(false);
            if (key === 'password') setChanging(true);
            else if (mayDiscard()) void logout();
          },
        }}
      >
        <Button
          type="text"
          aria-label={`Account of ${name ?? ''}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          style={{ height: 44 }}
        >
          <Avatar icon={<UserOutlined />} style={AVATAR} />
          {name}
          <DownOutlined style={{ fontSize: 11 }} />
        </Button>
      </Dropdown>
      <ChangePassword open={changing} onClose={() => setChanging(false)} />
    </>
  );
}
