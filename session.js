export async function login(url, username, password) {
    const response = await fetch('http://192.168.0.129/login.fcgi', {
        method: 'POST',
        headers: {
            'content-type': 'application/json'
        },
        body: JSON.stringify({
            login: '***',
            password: '***'
        })
    })



    return await response.json()
}

export async function logout (url, username, password, session) {
    const response = await fetch('http://192.168.0.129/logout.fcgi?session=SESSAO', {
        method: 'POST',
        headers: {
            'content-type': 'application/json'
        },
    })

    return await response.json()
    
}

