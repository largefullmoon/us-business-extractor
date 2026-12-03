import { useState } from 'react';
import { getToken, getUser, setSession } from './api.js';
import Login from './Login.jsx';
import Dashboard from './Dashboard.jsx';

export default function App() {
  const [authed, setAuthed] = useState(!!getToken());
  const [user, setUser] = useState(getUser());

  function onLogin(token, username) {
    setSession(token, username);
    setUser(username);
    setAuthed(true);
  }
  function onLogout() {
    setSession('');
    setAuthed(false);
  }

  return authed ? <Dashboard user={user} onLogout={onLogout} /> : <Login onLogin={onLogin} />;
}
