export async function fetchApi<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem('token');
  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const response = await fetch(`/api${endpoint}`, {
    ...options,
    headers,
  });

  // A refused login is a wrong password, not an ended session: the form shows it.
  if ((response.status === 401 || response.status === 403) && endpoint !== '/auth/login') {
    localStorage.removeItem('token');
    window.location.href = '/login';
    throw new Error('Unauthorized');
  }

  if (!response.ok) {
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      const error = await response.json();
      // Validation errors say what is wrong in `issues`; `error` is the same for all of them.
      throw new Error(error.issues?.[0]?.message || error.error || error.message || 'API request failed');
    } else {
      const text = await response.text();
      throw new Error(`API error (${response.status}): ${text.slice(0, 100)}`);
    }
  }

  return response.json();
}
